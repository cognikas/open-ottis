// The scheduler (docs/phase-2b.md §5.4, §5.5, §9, §10): one pass every 15 s, each step safe to run twice and from two processes:
//   reminders   a due reminder becomes ONE `reminder` event (inserted first, keyed rem:<id>:<due>), then the reminder
//               moves scheduled -> fired by a conditional update; nothing fires in quiet hours
//   expiry      old scheduled, fired-but-untaken and finished reminders expire or are removed; outside shadow mode
//               one set in shadow expires at once and never fires (handlers/shadow.ts)
//   brief       a `schedule` event once a day at settings.morningBrief, keyed brief:<date>
//   holds       a held action whose `heldUntil` came is decided again by redecide() and acts only on `allow`;
//               one older than 24 h expires and the owner is told by a fixed notice naming the chat only; outside shadow
//               mode one held in shadow expires at once, untold (handlers/shadow.ts)
//   checking    an action left in `checking` by a crash goes back to the status it waited in
//   approvals   an approval granted in the panel in the last 15 minutes is run once by redecide(); not under the Stop switch
import type { Collection, Db } from 'mongodb';
import type { RaiseAlert } from './alerts.ts';
import { auditOutcome } from './audit.ts';
import type { AuditWriter } from './audit.ts';
import type { PolicyHolder, LoadedPolicy } from './policy.ts';
import { standingActor } from './events/actor.ts';
import { insertToolEvent } from './events/insert.ts';
import { ACTIONS, DAY_MS, EVENTS, expiresAtFor, newEventId, TEST_DB, timeZoneOf } from './events/model.ts';
import type { ClaimKey } from './events/claims.ts';
import type { Directory, KnownDoc, KnownEvent } from './events/model.ts';
import { hasIntakeSeal, KNOWN_FIELDS, KNOWN_PROJECTION } from './events/seal.ts';
import type { SealKey } from './events/seal.ts';
import type { SendDirectory } from './handlers/facts.ts';
import { nextLocal } from './handlers/facts.ts';
import { isExcludedChat } from './handlers/ids.ts';
import { inQuietHours, KEEP_MS, REMINDERS, STALE_MS } from './handlers/reminders.ts';
import { NOT_WAITING_MESSAGE, redecide, WAITING_STATUSES } from './handlers/send.ts';
import type { SendDeps } from './handlers/send.ts';
import { notShadowWork, shadowBarred, shadowStamp } from './handlers/shadow.ts';
import { safeName, UNKNOWN_CHAT } from './names.ts';
import { runApproved } from './handlers/approved.ts';

export const SCHEDULER_MS = 15_000;
/** A held action older than this expires and the owner is told. */
export const HOLD_MAX_MS = DAY_MS;
/** A fired reminder whose event nobody took in this time expires with it. */
export const UNTAKEN_MS = DAY_MS;
/** A hold is decided again at most once a minute, whatever came of the last try. */
/** An expired hold's notice is tried again at most this often, for at most a day. */
export const NOTICE_RETRY_MS = 60 * 60_000;
export const NOTICE_RETRY_MAX_MS = DAY_MS;
/** A reminder event this old with no fired reminder behind it is dropped. */
export const ORPHAN_GRACE_MS = 30_000;
export const REDECIDE_GAP_MS = 60_000;
/** An action in `checking` this long with nothing sent is put back. */
export const CHECKING_STALE_MS = 5 * 60_000;
/** The brief is still inserted this long after its time (a restart); later, the day's is skipped. */
export const BRIEF_GRACE_MS = 6 * 60 * 60_000;
const BATCH = 25;
const HHMM = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

export interface SchedulerDeps {
  db: () => Db;
  policy: Pick<PolicyHolder, 'state'>;
  audit: AuditWriter;
  raise: RaiseAlert;
  sealKey: SealKey;
  /** What redecide() needs: the database, OpenWA, alerts. */
  send: SendDeps;
  /** Tells the owner a held message expired: the chat's name only, never the text. */
  /** Throws when the notice was not delivered, so it is tried again. */
  notifyExpired: (args: { action: ClaimKey; policy: LoadedPolicy; chatName: string; now: Date }) => Promise<void>;
  now?: () => Date;
}

export interface PassSummary {
  fired: number;
  expired: number;
  brief: boolean;
  released: number;
  heldExpired: number;
  putBack: number;
  /** Approvals run this pass. */
  approved: number;
}

export interface Scheduler {
  start(): void;
  stop(): Promise<void>;
  /** One pass now (tests, and the timer). Two at once share the one running. */
  pass(): Promise<PassSummary>;
}

const dateKey = (at: Date, tz: string): string => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
};

export function createScheduler(deps: SchedulerDeps): Scheduler {
  const clock = deps.now ?? (() => new Date());
  // When each failing approval was last audited (at most one every 5 minutes).
  const approvalFailures = new Map<string, number>();
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<PassSummary> | null = null;
  let logged = false;
  let briefDone: string | null = null;

  // --- Reminders ---------------------------------------------------------------------------------

  async function fire(db: Db, dir: Directory & SendDirectory, now: Date): Promise<number> {
    if (inQuietHours(now, dir)) return 0; // waits for 08:00, still scheduled
    const reminders = db.collection<Record<string, unknown>>(REMINDERS);
    const due = await reminders.find({ status: 'scheduled', dueAt: { $lte: now }, ...notShadowWork(deps.send.mode) } as never).sort({ dueAt: 1 }).limit(BATCH).toArray();
    let fired = 0;
    for (const r of due) {
      const dueAt = r.dueAt as Date;
      if (dueAt.getTime() + STALE_MS <= now.getTime()) continue; // expired below, never fired
      // The chat as the directory is now: known, and not an excluded person's. Else it is dropped, not fired.
      const chat = dir.chat(r.chatId);
      const waId = chat?.waIds?.[0] ?? '';
      if (!chat || isExcludedChat(dir, { waId, chat })) {
        await reminders.updateOne({ _id: r._id, status: 'scheduled' } as never, { $set: { status: 'expired', expiredAt: now, expiresAt: new Date(now.getTime() + KEEP_MS) } } as never);
        continue;
      }
      const key = deps.sealKey();
      const ev = await insertToolEvent(
        db,
        deps.audit,
        key,
        {
          _id: newEventId(now, timeZoneOf(dir)),
          kind: 'reminder',
          source: 'tools',
          at: now,
          expiresAt: expiresAtFor(now, dir),
          dedupeKey: `rem:${String(r._id)}:${dueAt.toISOString()}`,
          raw: { chatId: r.chatId, addressed: (r.setUnder as { addressed?: unknown } | undefined)?.addressed === true, topic: r.topic, note: r.note, reminderId: r._id },
          status: 'new',
          ...shadowStamp(deps.send.mode),
        },
        now,
      );
      if (!ev.made) {
        // The event was there already: only one still waiting may be fired with. One expired or taken
        // meanwhile (an orphan sweep, a crash) cannot be, so the reminder ends, loudly.
        const there = await db.collection<Record<string, unknown>>(EVENTS).findOne({ _id: ev.id } as never, { projection: { status: 1 } });
        if (there?.status !== 'new' && there?.status !== 'queued') {
          const gone = await reminders.updateOne({ _id: r._id, status: 'scheduled', dueAt } as never, { $set: { status: 'expired', expiredAt: now, expiresAt: new Date(now.getTime() + KEEP_MS) } } as never);
          if (gone.modifiedCount === 1) await deps.raise('tools.reminder-lost', { count: 1 });
          continue;
        }
      }
      const flip = await reminders.updateOne({ _id: r._id, status: 'scheduled', dueAt } as never, {
        $set: { status: 'fired', firedAt: now, firedEventId: ev.id, expiresAt: new Date(now.getTime() + KEEP_MS) },
      } as never);
      if (flip.modifiedCount === 1) {
        fired += 1;
        continue;
      }
      // Not ours to flip: another pass did it with this same event, or it was cancelled or replaced (a new dueAt) meanwhile.
      const now2 = await reminders.findOne({ _id: r._id } as never, { projection: { status: 1, firedEventId: 1 } });
      if (now2?.firedEventId !== ev.id) await db.collection(EVENTS).updateOne({ _id: ev.id, status: 'new' } as never, { $set: { status: 'expired' } } as never);
    }
    return fired;
  }

  /**
   * A reminder event whose reminder is not fired with it (a crash between the insert and the flip,
   * then a cancel or a new due time): expired, so it never runs. The grace leaves room for the flip.
   * Outside shadow mode, one fired in shadow and still waiting is expired too, with its reminder.
   */
  async function dropOrphans(db: Db, now: Date): Promise<void> {
    const events = db.collection<Record<string, unknown>>(EVENTS);
    const reminders = db.collection<Record<string, unknown>>(REMINDERS);
    const open = await events.find({ kind: 'reminder', source: 'tools', status: { $in: ['new', 'queued'] }, at: { $lte: new Date(now.getTime() - ORPHAN_GRACE_MS) } } as never).limit(BATCH).toArray();
    for (const e of open) {
      const id = (e.raw as { reminderId?: unknown } | undefined)?.reminderId;
      const r = typeof id === 'string' ? await reminders.findOne({ _id: id } as never, { projection: { firedEventId: 1, shadow: 1 } }) : null;
      const barred = shadowBarred(deps.send.mode, r);
      if (r?.firedEventId === e._id && !barred) continue;
      await events.updateOne({ _id: e._id, status: { $in: ['new', 'queued'] } } as never, { $set: { status: 'expired' } } as never);
      if (barred) await reminders.updateOne({ _id: id, status: 'fired', firedEventId: e._id } as never, { $set: { status: 'expired', expiredAt: now, expiresAt: new Date(now.getTime() + KEEP_MS) } } as never);
    }
  }

  async function expireReminders(db: Db, now: Date): Promise<number> {
    const reminders = db.collection<Record<string, unknown>>(REMINDERS);
    const events = db.collection<Record<string, unknown>>(EVENTS);
    const gone = { status: 'expired', expiredAt: now, expiresAt: new Date(now.getTime() + KEEP_MS) };
    let n = 0;
    const old = { dueAt: { $lte: new Date(now.getTime() - STALE_MS) } };
    // Set in shadow, and the mode is another: expired now, never fired.
    const stale = await reminders.find({ status: 'scheduled', ...(deps.send.mode === 'shadow' ? old : { $or: [old, { shadow: true }] }) } as never).limit(BATCH).toArray();
    for (const r of stale) {
      const x = await reminders.updateOne({ _id: r._id, status: 'scheduled' } as never, { $set: gone } as never);
      n += x.modifiedCount;
    }
    const untaken = await reminders.find({ status: 'fired', firedAt: { $lte: new Date(now.getTime() - UNTAKEN_MS) } } as never).limit(BATCH).toArray();
    for (const r of untaken) {
      const ev = await events.findOne({ _id: r.firedEventId } as never, { projection: { status: 1 } });
      if (ev && ev.status !== 'new' && ev.status !== 'queued') continue; // taken: it ran its course
      if (ev) await events.updateOne({ _id: r.firedEventId, status: { $in: ['new', 'queued'] } } as never, { $set: { status: 'expired' } } as never);
      const x = await reminders.updateOne({ _id: r._id, status: 'fired' } as never, { $set: gone } as never);
      n += x.modifiedCount;
    }
    return n;
  }

  // --- The morning brief -------------------------------------------------------------------------

  async function brief(db: Db, dir: Directory & SendDirectory, now: Date): Promise<boolean> {
    const at = dir.settings && (dir.settings as { morningBrief?: unknown }).morningBrief;
    if (typeof at !== 'string' || !HHMM.test(at)) return false;
    const next = nextLocal(now, at, dir);
    if (!next) return false;
    const last = new Date(next.getTime() - DAY_MS); // today's time, or yesterday's if it is still ahead
    if (now.getTime() - last.getTime() > BRIEF_GRACE_MS) return false;
    const date = dateKey(last, timeZoneOf(dir));
    if (briefDone === date) return false;
    const ev = await insertToolEvent(
      db,
      deps.audit,
      deps.sealKey(),
      { _id: newEventId(now, timeZoneOf(dir)), kind: 'schedule', source: 'tools', at: now, expiresAt: expiresAtFor(now, dir), dedupeKey: `brief:${date}`, raw: { date }, status: 'new', ...shadowStamp(deps.send.mode) },
      now,
    );
    briefDone = date;
    return ev.made;
  }

  // --- Holds -------------------------------------------------------------------------------------

  /** The held action's own event as a handler sees it, or null when it cannot be known (gone, unsealed). */
  async function eventOf(db: Db, id: string, dir: Directory, now: Date): Promise<KnownEvent | null> {
    const doc = await db.collection<Record<string, unknown>>(EVENTS).findOne({ _id: id } as never, { projection: KNOWN_PROJECTION });
    if (!doc || !hasIntakeSeal(deps.sealKey(), doc as never)) return null;
    const a = await standingActor(doc as never, { db, directory: dir, now, testDb: db.databaseName === TEST_DB });
    if (!a.ok) return null;
    const known = Object.fromEntries(KNOWN_FIELDS.filter((f) => f in doc).map((f) => [f, doc[f]])) as unknown as KnownDoc;
    return { id, doc: known, actor: a.actor, claim: null };
  }

  /** tools.send-unknown once for an action a person must look at (the flag is set by the call that raises). */
  async function raiseUnknown(actions: Collection<Record<string, unknown>>, a: Record<string, unknown>): Promise<void> {
    if (a.unknownRaised === true) return;
    const m = await actions.updateOne({ _id: a._id, status: 'checking', unknownRaised: { $ne: true } } as never, { $set: { unknownRaised: true } } as never);
    if (m.modifiedCount === 1) await deps.raise('tools.send-unknown', { kind: a.tool === 'relay' ? 'relay' : 'send_message', count: 1 });
  }

  /** The notice of an expired hold: kept as notified only once it went; tried again at most hourly for 24 h, then an alert. */
  async function notifyExpired(actions: Collection<Record<string, unknown>>, db: Db, policy: LoadedPolicy, dir: Directory, now: Date): Promise<void> {
    const open = await actions.find({ status: 'expired', holdExpired: true, expiryNotified: { $ne: true }, expiryGaveUp: { $ne: true }, ...notShadowWork(deps.send.mode) } as never).limit(BATCH).toArray();
    for (const a of open) {
      const since = a.expiredAt as Date;
      if (since.getTime() <= now.getTime() - NOTICE_RETRY_MAX_MS) {
        const g = await actions.updateOne({ _id: a._id, expiryGaveUp: { $ne: true } } as never, { $set: { expiryGaveUp: true } } as never);
        if (g.modifiedCount === 1) await deps.raise('tools.hold-expired', { kind: a.tool === 'relay' ? 'relay' : 'send_message', count: 1 });
        continue;
      }
      const last = a.noticeTriedAt;
      if (last instanceof Date && last.getTime() > now.getTime() - NOTICE_RETRY_MS) continue;
      const took = await actions.updateOne({ _id: a._id, noticeTriedAt: last ?? { $exists: false } } as never, { $set: { noticeTriedAt: now } } as never);
      if (took.modifiedCount !== 1) continue;
      try {
        const to = (a.proposed as { to?: { name?: unknown } } | undefined)?.to?.name;
        const chatName = safeName(to) ?? safeName(dir.chat(a.chatId)?.name) ?? UNKNOWN_CHAT;
        await deps.notifyExpired({ action: { eventId: String(a.eventId), toolUseId: String(a.toolUseId) }, policy, chatName, now });
        await actions.updateOne({ _id: a._id } as never, { $set: { expiryNotified: true } } as never);
      } catch {
        console.error('ottis-tools: the notice of an expired hold failed; it is tried again');
      }
    }
  }

  async function holds(db: Db, policy: LoadedPolicy, now: Date): Promise<{ released: number; expired: number; putBack: number }> {
    const actions = db.collection<Record<string, unknown>>(ACTIONS);
    const dir = policy.directory as Directory;
    const out = { released: 0, expired: 0, putBack: 0 };
    const usable = notShadowWork(deps.send.mode);

    // Held in shadow, and the mode is another: expired, never released; the owner never saw it, so is not told.
    if (deps.send.mode !== 'shadow') {
      for (const a of await actions.find({ status: 'held', shadow: true } as never).limit(BATCH).toArray()) {
        const x = await actions.updateOne({ _id: a._id, status: 'held' } as never, { $set: { status: 'expired', expiredAt: now, code: 'shadow' } } as never);
        if (x.modifiedCount !== 1) continue;
        out.expired += 1;
        await deps.audit({ at: now, type: 'action.hold-expired', eventId: String(a.eventId), toolUseId: String(a.toolUseId), targetChatId: (a.proposed as { to?: { id?: unknown } } | undefined)?.to?.id ?? a.chatId ?? null }).catch(() => undefined);
      }
    }

    // Too old: expired, and the owner told once.
    const old = await actions.find({ status: 'held', at: { $lte: new Date(now.getTime() - HOLD_MAX_MS) }, ...usable } as never).limit(BATCH).toArray();
    for (const a of old) {
      const x = await actions.updateOne({ _id: a._id, status: 'held' } as never, { $set: { status: 'expired', expiredAt: now, holdExpired: true } } as never);
      if (x.modifiedCount !== 1) continue;
      out.expired += 1;
      await deps.audit({ at: now, type: 'action.hold-expired', eventId: String(a.eventId), toolUseId: String(a.toolUseId), targetChatId: (a.proposed as { to?: { id?: unknown } } | undefined)?.to?.id ?? a.chatId ?? null }).catch(() => undefined);
    }
    await notifyExpired(actions, db, policy, dir, now);

    // A crash between taking an action to decide it again and what came of it: back to the status it
    // waited in. If a notice may have gone out (notices), a person looks instead: raised once.
    const stuck = await actions.find({ status: 'checking', redecidedAt: { $lte: new Date(now.getTime() - CHECKING_STALE_MS) }, proposed: { $exists: true } } as never).limit(BATCH).toArray();
    for (const a of stuck) {
      // Only a notice written since the take counts: earlier ones (a question's copies) stay on the action.
      const since = Array.isArray(a.notices) ? a.notices.length - (typeof a.checkingNotices === 'number' ? a.checkingNotices : 0) : 0;
      if (since > 0) {
        await raiseUnknown(actions, a);
        continue;
      }
      const back = a.checkingFrom;
      if (typeof back !== 'string' || !WAITING_STATUSES.includes(back)) {
        await raiseUnknown(actions, a); // no way to know where it waited: a person looks
        continue;
      }
      const x = await actions.updateOne({ _id: a._id, status: 'checking', redecidedAt: a.redecidedAt } as never, { $set: { status: back } } as never);
      out.putBack += x.modifiedCount;
    }

    // Due: decided again as it was held. redecide() acts only on allow and takes the action once.
    const due = await actions.find({ status: 'held', heldUntil: { $lte: now }, ...usable } as never).sort({ heldUntil: 1 }).limit(BATCH).toArray();
    for (const a of due) {
      const again = a.redecidedAt instanceof Date && a.redecidedAt.getTime() > now.getTime() - REDECIDE_GAP_MS;
      if (again) continue;
      const event = await eventOf(db, String(a.eventId), dir, now);
      if (!event) continue; // it expires with its 24 h
      try {
        const res = await redecide(deps.send, { action: { eventId: String(a.eventId), toolUseId: String(a.toolUseId) }, event, as: { mode: 'original' }, policy, now });
        const r = res.result;
        if (r.is_error && r.content.message === NOT_WAITING_MESSAGE) continue; // another pass took it: that one audits
        await deps
          .audit({
            at: now,
            type: 'action.redecided',
            eventId: String(a.eventId),
            toolUseId: String(a.toolUseId),
            by: 'release',
            refId: null,
            answerEventId: null,
            actor: res.audit?.actor ?? null,
            verdict: res.audit?.verdict ?? null,
            ruleId: res.audit?.ruleId ?? null,
            outcome: auditOutcome(r, res.audit),
            error: r.is_error ? r.content.error : null,
            targetChatId: res.audit?.targetChatId ?? null,
            messageIds: res.audit?.messageIds ?? [],
          })
          .catch(() => undefined);
        out.released += 1;
      } catch {
        console.error('ottis-tools: deciding a held action again failed');
      }
    }
    return out;
  }

  // --- The pass ----------------------------------------------------------------------------------

  async function once(): Promise<PassSummary> {
    const sum: PassSummary = { fired: 0, expired: 0, brief: false, released: 0, heldExpired: 0, putBack: 0, approved: 0 };
    const state = deps.policy.state();
    if (!state.ok || !state.snapshot) return sum; // fail closed: nothing is decided without the live policy
    const policy = state.snapshot;
    const dir = policy.directory as Directory & SendDirectory;
    const db = deps.db();
    const now = clock();
    const step = async (f: () => Promise<void>): Promise<void> => {
      try {
        await f();
      } catch (err) {
        if (!logged) console.error(`ottis-tools: a scheduler step failed (${err instanceof Error ? err.name : 'error'})`);
        logged = true;
      }
    };
    await step(async () => void (sum.expired += await expireReminders(db, now)));
    await step(async () => void (sum.fired += await fire(db, dir, now)));
    await step(() => dropOrphans(db, now));
    await step(async () => void (sum.brief = await brief(db, dir, now)));
    await step(async () => {
      const h = await holds(db, policy, now);
      sum.released = h.released;
      sum.heldExpired = h.expired;
      sum.putBack = h.putBack;
    });
    // After the holds, so an action a crash left in `checking` is waiting again first.
    await step(async () => void (sum.approved = await runApproved({ send: deps.send, audit: deps.audit, eventOf, clock, failures: approvalFailures }, db, policy, now)));
    return sum;
  }

  const pass = (): Promise<PassSummary> => {
    running ??= once().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    start() {
      if (timer) return;
      timer = setInterval(() => void pass(), SCHEDULER_MS);
      timer.unref();
      void pass();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running?.catch(() => undefined);
    },
    pass,
  };
}
