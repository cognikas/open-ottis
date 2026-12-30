// Intake (docs/phase-2b.md §4.2): takes `new` events from a change stream (poll every 5 s as fallback), one at a time, steps 0 to 6;
// computed fields are set from scratch and sealed in one update that holds only while the event is `new`. Talk lines (§7) are polled every 2 s;
// only the owner user's become carlos-session events (insert.ts), others are marked `skipped`. Nothing is taken while the policy or seal key is unavailable.
// A listener's message whose actor is Carlos is confirmed with OpenWA before it is queued (confirm.ts, docs/phase-3.md §6):
// refused as `unconfirmed` when it is stale or OpenWA does not have it as stored, left `new` while OpenWA cannot be asked or
// is not ready. While the confirmer does not ask for a waiting event's chat, the poll skips that event, so it reaches the rest.
import { MongoError, MongoNetworkError, MongoNotConnectedError, MongoServerSelectionError, MongoTopologyClosedError } from 'mongodb';
import type { ChangeStream, Db } from 'mongodb';
import type { AuditWriter } from '../audit.ts';
import { shadowStamp } from '../handlers/shadow.ts';
import type { OpenWa, OpenWaMode } from '../openwa/types.ts';
import type { PolicyHolder } from '../policy.ts';
import { eventActor, isCarlosTrust, storedActor } from './actor.ts';
import { asTalkLine, carlosUserId } from './carlos.ts';
import { createConfirmer, inTime } from './confirm.ts';
import { cutoff, EVENTS, expiresAtFor, INTAKE_ATTEMPTS, MAX_FUTURE_MS, newEventId, TALK, TEST_DB, timeZoneOf, TOOLS_TALK_AUTHOR, ZERO_COUNTERS } from './model.ts';
import type { Directory, EventDoc, EventView, RuleDoc, StoredActor } from './model.ts';
import { insertToolEvent } from './insert.ts';
import { asWaRaw } from './raw.ts';
import { acceptedInsert, intakeSeal } from './seal.ts';
import type { SealKey } from './seal.ts';
import { intakeFacts, isView } from './view.ts';

export const INTAKE_POLL_MS = 5_000;
export const TALK_POLL_MS = 2_000;
const POLL_BATCH = 100;
/** Events left `new` because OpenWA could not confirm them, skipped by the poll while their chat rests: at most this many. */
const MAX_WAITING = 1_000;
const TALK_BATCH = 20;

/** What an owner event answers, if anything (step 4). */
export interface QuestionMatch {
  questionId: string;
  /** Intake settled it (an inbox reply, a yes executed in code): it never reaches the loop. */
  handled: boolean;
  /** What the view says about it (view.answers_question): ids and short text only. */
  answersQuestion?: Record<string, unknown> | null;
}

/** Asked once per owner event before it is queued; it may act, so it keeps its own exactly-once claim (intake may ask again). */
export type MatchQuestion = (input: { db: Db; event: EventDoc; actor: StoredActor; view: EventView; directory: Directory; now: Date }) => Promise<QuestionMatch | null>;

export const NO_QUESTION_MATCH: MatchQuestion = async () => null;

export interface IntakeDeps {
  db: () => Db;
  policy: PolicyHolder;
  audit: AuditWriter;
  sealKey: SealKey;
  now?: () => Date;
  matchQuestion?: MatchQuestion;
  /** OTTIS_OPENWA_MODE: in shadow the events intake inserts (talk lines) are stamped (handlers/shadow.ts). */
  mode: OpenWaMode;
  /** The tools' OpenWA adapter for the mode: a listener's message is read back from it before it gets Carlos's trust. */
  openwa: OpenWa;
  pollMs?: number;
  talkPollMs?: number;
}

export type IntakeOutcome = 'queued' | 'handled' | 'failed' | 'expired' | 'skipped' | 'waiting';

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'unknown');

/** The refusals intake audits as event.refused. */
const AUDITED_REFUSALS: ReadonlySet<string> = new Set(['refused-insert', 'intake-error', 'unconfirmed']);

// server codes of a replica set changing hands or shutting down
const TRANSIENT_CODES = new Set([6, 7, 89, 91, 189, 262, 9001, 10107, 11600, 11602, 13435, 13436]);

/** True when a failure is the database's (unreachable, or an election), not the event's. */
export function isTransient(err: unknown): boolean {
  if (err instanceof MongoNetworkError || err instanceof MongoServerSelectionError || err instanceof MongoNotConnectedError || err instanceof MongoTopologyClosedError) return true;
  if (!(err instanceof MongoError)) return false;
  if (err.hasErrorLabel('RetryableWriteError') || err.hasErrorLabel('TransientTransactionError') || err.hasErrorLabel('RetryableError')) return true;
  return typeof err.code === 'number' && TRANSIENT_CODES.has(err.code);
}

export function createIntake(deps: IntakeDeps) {
  const now = deps.now ?? (() => new Date());
  const matchQuestion = deps.matchQuestion ?? NO_QUESTION_MATCH;
  const confirmer = createConfirmer(deps.openwa, { now: () => now().getTime() });
  /** Events left new while OpenWA could not confirm them, oldest first, with the WhatsApp chat each names. */
  const waiting = new Map<string, string>();
  const queue = new Set<string>();
  /** Failed intakes per event id, after it was read (in memory: a restart starts again). */
  const attempts = new Map<string, number>();
  let draining: Promise<void> | null = null;
  let stream: ChangeStream | null = null;
  let streamLogged = false;
  let pollLogged = false;
  let keyLogged = false;
  let confirmLogged = false;
  let stopped = false;
  // The change stream is opened only by start(): a poll called on its own (a test, a one-off) leaves none behind.
  let started = false;
  const timers: NodeJS.Timeout[] = [];

  /** Settles a `new` event at intake; nothing changes if another intake got there first. */
  async function close(id: string, update: { $set: Record<string, unknown>; $unset?: Record<string, ''> }): Promise<boolean> {
    const r = await deps.db().collection<EventDoc>(EVENTS).updateOne({ _id: id, status: 'new' }, update);
    return r.modifiedCount === 1;
  }

  /** Fails a `new` event with a code; it is kept as long as the settings say from now, whatever it was inserted with. */
  async function refuse(id: string, code: string, at: Date, directory: Directory): Promise<IntakeOutcome> {
    if (await close(id, { $set: { status: 'failed', outcome: { kind: 'failed', code }, lease: null, doneAt: at, intakeAt: at, expiresAt: expiresAtFor(at, directory) } })) {
      console.error(`ottis-tools: event ${id} refused at intake (${code})`);
      if (AUDITED_REFUSALS.has(code)) await deps.audit({ at, type: 'event.refused', eventId: id, code, where: 'intake' });
    }
    return 'failed';
  }

  /** Steps 0 to 6 for one event read as `new`. */
  async function intakeOf(db: Db, event: EventDoc, key: Buffer, directory: Directory, rules: RuleDoc[], at: Date): Promise<IntakeOutcome> {
    const id = event._id;
    if (!acceptedInsert(key, event)) return refuse(id, 'refused-insert', at, directory);
    if (!(event.at instanceof Date) || Number.isNaN(event.at.getTime())) return refuse(id, 'bad-at', at, directory);
    if (event.at.getTime() > at.getTime() + MAX_FUTURE_MS) return refuse(id, 'bad-time', at, directory);
    if (event.at.getTime() <= cutoff(at).getTime()) return (await close(id, { $set: { status: 'expired', lease: null, doneAt: at, intakeAt: at, expiresAt: expiresAtFor(at, directory) } })) ? 'expired' : 'skipped';
    const a = await eventActor(event, { db, directory, now: at, testDb: db.databaseName === TEST_DB });
    if (!a.ok) return refuse(id, a.code, at, directory);
    const f = await intakeFacts(event, a.actor, a.line, { db, directory, rules, now: at });
    if (!f.ok) return refuse(id, f.code, at, directory);
    // after the facts, so an event refused for its chat or key never makes OpenWA read a chat; before anything may act
    if (event.kind === 'wa-message' && event.source === 'listener' && a.actor.trust === 'carlos-whatsapp') {
      const raw = asWaRaw(event.raw);
      const word = raw && inTime(raw, event.at, at) ? await confirmer.confirm(raw, directory) : 'unconfirmed';
      if (raw && word === 'unavailable') {
        if (!confirmLogged) console.error(`ottis-tools: OpenWA could not be asked to confirm event ${id}; intake waits`);
        confirmLogged = true;
        waiting.delete(id);
        waiting.set(id, raw.chat);
        for (const old of waiting.keys()) {
          if (waiting.size <= MAX_WAITING) break;
          waiting.delete(old);
        }
        return 'waiting';
      }
      confirmLogged = false;
      if (word !== 'confirmed') return refuse(id, 'unconfirmed', at, directory);
    }
    const actor = storedActor(a.actor);
    let view = f.facts.view;
    let handled = false;
    let links: { questionId?: string; reminderId?: string } | null = null;
    if (isCarlosTrust(actor.trust)) {
      const match = await matchQuestion({ db, event, actor, view, directory, now: at });
      if (match) {
        links = { questionId: match.questionId };
        view = { ...view, answers_question: match.answersQuestion ?? null };
        handled = match.handled === true;
      }
    }
    // a reminder names itself from the sealed raw, so the model can cancel it by id
    if (event.kind === 'reminder' && typeof event.raw.reminderId === 'string') links = { reminderId: event.raw.reminderId };
    if (!isView(view)) return refuse(id, 'bad-view', at, directory);
    // Every computed field from scratch: nothing the inserter may have put there survives.
    const computed = { chatId: f.facts.chatId, actor, addressed: f.facts.addressed, view, ...(links ? { links } : {}) };
    const sealed = intakeSeal(key, { _id: id, kind: event.kind, source: event.source, dedupeKey: event.dedupeKey, at: event.at, raw: event.raw, ...computed });
    const set = {
      ...computed,
      seen: f.facts.seen,
      counters: { ...ZERO_COUNTERS },
      expiresAt: expiresAtFor(event.at, directory),
      status: handled ? 'handled' : 'queued',
      'seal.intake': sealed,
      intakeAt: at,
      ...(handled ? { doneAt: at } : {}),
    };
    const unset: Record<string, ''> = { lease: '', outcome: '', takenAt: '', ...(links ? {} : { links: '' }), ...(handled ? {} : { doneAt: '' }) };
    if (!(await close(id, { $set: set, $unset: unset }))) return 'skipped';
    return handled ? 'handled' : 'queued';
  }

  /** Intake of one event. Throws on a database failure (the poll retries); the third other failure for an id fails it as intake-error. */
  async function processOne(id: string): Promise<IntakeOutcome> {
    const state = deps.policy.state();
    if (!state.ok || !state.snapshot) return 'waiting';
    let key: Buffer;
    try {
      key = deps.sealKey();
      keyLogged = false;
    } catch {
      if (!keyLogged) console.error('ottis-tools: the seal key could not be read (the audit key); intake waits');
      keyLogged = true;
      return 'waiting';
    }
    const db = deps.db();
    const event = await db.collection<EventDoc>(EVENTS).findOne({ _id: id, status: 'new' });
    if (!event) {
      waiting.delete(id);
      return 'skipped';
    }
    const at = now();
    try {
      const out = await intakeOf(db, event, key, state.snapshot.directory as Directory, state.snapshot.ruleset.rules as RuleDoc[], at);
      attempts.delete(id);
      if (out !== 'waiting') waiting.delete(id);
      return out;
    } catch (err) {
      if (isTransient(err)) throw err; // not the event's fault: not counted
      const n = (attempts.get(id) ?? 0) + 1;
      if (n < INTAKE_ATTEMPTS) {
        attempts.set(id, n);
        throw err;
      }
      attempts.delete(id);
      console.error(`ottis-tools: intake of ${id} failed ${n} times (${errName(err)}); it fails as intake-error`);
      return refuse(id, 'intake-error', at, state.snapshot.directory as Directory);
    }
  }

  function drain(): Promise<void> {
    if (!draining) {
      draining = (async () => {
        for (;;) {
          const next = queue.values().next();
          if (next.done) break;
          queue.delete(next.value);
          try {
            await processOne(next.value);
          } catch (err) {
            // The event stays `new`: the next poll takes it again.
            console.error(`ottis-tools: intake of ${next.value} failed (${errName(err)})`);
          }
        }
      })().finally(() => {
        draining = null;
        if (queue.size && !stopped) void drain();
      });
    }
    return draining;
  }

  function enqueue(id: unknown): Promise<void> {
    if (typeof id === 'string' && id.length <= 30) queue.add(id);
    return drain();
  }

  function openStream(): void {
    if (stream || stopped || !started) return;
    try {
      const s = deps
        .db()
        .collection(EVENTS)
        .watch([{ $match: { operationType: 'insert', 'fullDocument.status': 'new' } }]);
      s.on('change', (c) => {
        streamLogged = false;
        void enqueue((c as { documentKey?: { _id?: unknown } }).documentKey?._id);
      });
      s.on('error', (err) => {
        if (!streamLogged) console.error(`ottis-tools: the events change stream failed (${errName(err)}); the 5 s poll goes on`);
        streamLogged = true;
        if (stream === s) stream = null;
        void s.close().catch(() => undefined);
      });
      s.on('close', () => {
        if (stream === s) stream = null;
      });
      stream = s;
    } catch {
      stream = null;
    }
  }

  /** Every `new` event, oldest first (the fallback, and the first pass at start). */
  async function poll(): Promise<void> {
    try {
      openStream();
      // the events left waiting whose chat the confirmer does not ask for yet would only fill the batch: the next ones are read instead
      const skip = [...waiting].filter(([, chat]) => confirmer.resting(chat)).map(([id]) => id);
      const found = await deps
        .db()
        .collection<EventDoc>(EVENTS)
        .find({ status: 'new', ...(skip.length ? { _id: { $nin: skip } } : {}) }, { projection: { _id: 1 } })
        .sort({ at: 1 })
        .limit(POLL_BATCH)
        .toArray();
      pollLogged = false;
      for (const e of found) queue.add(e._id);
    } catch (err) {
      if (!pollLogged) console.error(`ottis-tools: the intake poll failed (${errName(err)})`);
      pollLogged = true;
    }
    await drain();
  }

  /** Turns the owner user's new talk lines into carlos-session events. Returns how many it made. */
  async function pollTalk(): Promise<number> {
    const db = deps.db();
    const at = now();
    const talk = db.collection<Record<string, unknown>>(TALK);
    const lines = await talk
      .find({ at: { $gt: cutoff(at) }, eventId: { $exists: false }, skipped: { $exists: false }, userId: { $ne: TOOLS_TALK_AUTHOR } }, { projection: { _id: 1, userId: 1, text: 1, at: 1 } })
      .sort({ at: 1 })
      .limit(TALK_BATCH)
      .toArray();
    if (!lines.length) return 0;
    const key = deps.sealKey(); // throws: no talk event without its seal (the poll logs it and tries again)
    // read once per poll: no owner user (none marked, or several) means no talk events
    const carlos = await carlosUserId(db, at);
    const directory = (deps.policy.state().snapshot?.directory ?? null) as Directory | null;
    const markSkipped = (lineId: unknown, why: string) => talk.updateOne({ _id: lineId, eventId: { $exists: false } } as never, { $set: { skipped: why, checkedAt: at } });
    let made = 0;
    for (const doc of lines) {
      const line = asTalkLine(doc);
      if (!line) {
        await markSkipped(doc._id, 'bad-line');
        continue;
      }
      const skip = carlos === null ? 'no-carlos-user' : line.userId !== carlos ? 'not-carlos' : null;
      if (skip) {
        await markSkipped(doc._id, skip);
        continue;
      }
      const eventAt = line.at.getTime() > at.getTime() ? at : line.at;
      let event;
      try {
        // A key made already (a poll that stopped before marking the line) gives that sealed event back.
        event = await insertToolEvent(db, deps.audit, key, {
          _id: newEventId(eventAt, timeZoneOf(directory)),
          kind: 'carlos-session',
          source: 'tools',
          at: eventAt,
          expiresAt: expiresAtFor(eventAt, directory),
          dedupeKey: `talk:${line.id}`,
          raw: { talkId: line.id, userId: line.userId, text: line.text },
          status: 'new',
          ...shadowStamp(deps.mode),
        }, at);
      } catch (err) {
        // The validator refused it: this line can never become an event, so it must not block the next ones.
        if ((err as { code?: unknown }).code === 121) {
          await markSkipped(doc._id, 'bad-line');
          continue;
        }
        throw err; // an id clash or the database: the next poll tries again
      }
      if (event.made) made += 1;
      await talk.updateOne({ _id: doc._id }, { $set: { eventId: event.id } });
    }
    return made;
  }

  let talkLogged = false;
  const safeTalk = () =>
    pollTalk().then(
      () => (talkLogged = false),
      (err: unknown) => {
        if (!talkLogged) console.error(`ottis-tools: the talk poll failed (${errName(err)})`);
        talkLogged = true;
      },
    );

  function start(): void {
    stopped = false;
    started = true;
    void poll();
    void safeTalk();
    timers.push(setInterval(() => void poll(), deps.pollMs ?? INTAKE_POLL_MS), setInterval(() => void safeTalk(), deps.talkPollMs ?? TALK_POLL_MS));
    for (const t of timers) t.unref();
  }

  async function stop(): Promise<void> {
    stopped = true;
    started = false;
    for (const t of timers.splice(0)) clearInterval(t);
    queue.clear();
    const s = stream;
    stream = null;
    await s?.close().catch(() => undefined);
    await draining?.catch(() => undefined);
  }

  return { processOne, poll, pollTalk, start, stop, enqueue, drain };
}

export type Intake = ReturnType<typeof createIntake>;
