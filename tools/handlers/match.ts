// The owner's answers to questions (docs/phase-2b.md §6.2): intake's step 4 (tools/events/intake.ts asks once
// per owner event, before it is queued). Only a message in the owner's own chats or the talk thread can answer one.
// A question matches by (1) a quote of its copy, (2) its ref, (3) the owner's next message with exactly one open.
// A session's question gets only a quote or ref match, and so does one drafted in shadow mode; outside shadow mode
// one made in shadow is never matched, nor is any answered by a talk line taken in there (shadow.ts). A bare yes to
// a code-built question decides its action again as the owner (redecide, exactly once); a bare no to a session's
// post rejects it.
// Exactly once: the first decision is kept on a row keyed (event, code:answer) and each effect is claimed on
// that row before it runs; the action's own claim makes a second yes a no-op (docs/phase-2b.md §6.2).
import type { Db } from 'mongodb';
import { auditOutcome } from '../audit.ts';
import type { AuditWriter } from '../audit.ts';
import { auditActor, CARLOS_TRUSTS, standingActor } from '../events/actor.ts';
import type { MatchQuestion, QuestionMatch } from '../events/intake.ts';
import { ACTIONS, DAY_MS, EVENTS, localTime, TEST_DB, timeZoneOf } from '../events/model.ts';
import type { Directory, EventDoc, EventView, KnownDoc, KnownEvent, StoredActor } from '../events/model.ts';
import { asWaRaw } from '../events/raw.ts';
import { hasIntakeSeal, KNOWN_FIELDS, KNOWN_PROJECTION } from '../events/seal.ts';
import type { SealKey } from '../events/seal.ts';
import { ANSWER_TEXT_MAX, isAnswersQuestion, PROPOSED_STATUSES } from '../events/view.ts';
import { cutPoints, holdsPhone, safeName, stripFormat, UNKNOWN_CHAT } from '../names.ts';
import type { OpenWaMode } from '../openwa/types.ts';
import type { LoadedPolicy, PolicyHolder } from '../policy.ts';
import { ottisRunning } from '../state.ts';
import { hasSecrets, sha256 } from './content.ts';
import type { SendDirectory } from './facts.ts';
import { isCarlosChat } from './guard.ts';
import { ANSWER_ROW, isBareNo, isBareYes, NEXT_MESSAGE_MS, QUESTIONS, refAtStart, withoutRef } from './questions.ts';
import type { QuestionDoc } from './questions.ts';
import { INBOX, NOT_WAITING_MESSAGE, redecide, replyCarlos } from './send.ts';
import type { ProposedAction, SendDeps } from './send.ts';
import { notShadowWork, shadowBarred, shadowStamp } from './shadow.ts';
import { postTalk } from './talk.ts';

/** An unread inbox item lives 14 days (§6.3). */
const INBOX_UNREAD_MS = 14 * DAY_MS;

export interface MatchDeps {
    /** The sends' deps, with onAsk: a yes decided again may ask. */
  send: SendDeps;
  audit: AuditWriter;
  policy: PolicyHolder;
  sealKey: SealKey;
    /** The asked action's event, as a handler sees it (tests replace it). */
  loadEvent?: (db: Db, id: string, directory: Directory, now: Date) => Promise<KnownEvent | null>;
}

type MatchedBy = 'quote' | 'ref' | 'next-message';
type AnswerKind = 'session' | 'yes' | 'no' | 'loop';

/** The row that keeps an answer's match. */
interface AnswerRow {
  eventId: string;
  toolUseId: string;
  questionId: string;
  by: MatchedBy;
  kind: AnswerKind;
  handled: boolean;
  answersQuestion: Record<string, unknown> | null;
  steps?: { acted?: Date; replied?: Date };
}

interface ActionDoc {
  status?: string;
  proposed?: ProposedAction;
  heldUntil?: Date | null;
  code?: string;
    /** A session's post names its session. */
  sessionId?: string;
    /** Set when a bare no ended it. */
  rejectedVia?: string;
  rejectedByEvent?: string;
}

/** The stored event as a handler sees it, for deciding an asked action again: its intake seal must hold and its actor still stand; null otherwise. */
export async function knownEventOf(db: Db, id: string, o: { sealKey: SealKey; directory: Directory; now: Date }): Promise<KnownEvent | null> {
  const doc = await db.collection<EventDoc>(EVENTS).findOne({ _id: id }, { projection: KNOWN_PROJECTION });
  if (!doc || !hasIntakeSeal(o.sealKey(), doc)) return null;
  const a = await standingActor(doc, { db, directory: o.directory, now: o.now, testDb: db.databaseName === TEST_DB });
  if (!a.ok) return null;
  const known = Object.fromEntries(KNOWN_FIELDS.filter((f) => f in doc).map((f) => [f, (doc as unknown as Record<string, unknown>)[f]])) as unknown as KnownDoc;
  return { id, doc: known, actor: a.actor, claim: null };
}

// --- Which question --------------------------------------------------------------------------------

/** His own chats and the talk page: where questions are asked, so where they are answered. */
function answersHere(event: EventDoc, view: EventView, dir: SendDirectory): boolean {
  if (event.kind === 'carlos-session') return true;
  return event.kind === 'wa-message' && view.chat !== null && isCarlosChat(dir.chat(view.chat.id));
}

async function findQuestion(db: Db, event: EventDoc, view: EventView, mode: OpenWaMode): Promise<{ q: QuestionDoc; by: MatchedBy } | null> {
  const questions = db.collection<QuestionDoc>(QUESTIONS);
  const open = { status: 'open' as const, ...notShadowWork(mode) };
  const text = view.message?.text ?? '';
  const quotedKey = view.message?.quoted?.id ?? null;
  if (quotedKey) {
    const q = await questions.findOne({ sentKeys: quotedKey, ...open });
    if (q) return { q, by: 'quote' };
  }
  const ref = refAtStart(text);
  if (ref) {
    const q = await questions.findOne({ ref, ...open });
    if (q) return { q, by: 'ref' };
  }
    // A drafted question was never seen, so no message is the answer to it.
  const listed = await questions.find({ ...open, drafted: { $ne: true } }).limit(2).toArray();
  const q = listed.length === 1 ? listed[0] : undefined;
  if (!q || q.origin === 'session') return null;
  const sentAt = q.sentAt ?? q.at;
  if (sentAt.getTime() > event.at.getTime() || event.at.getTime() - sentAt.getTime() > NEXT_MESSAGE_MS) return null;
    // The owner's NEXT message: none of the owner's events came in between.
  const between = await db
    .collection<EventDoc>(EVENTS)
    .findOne({ 'actor.trust': { $in: CARLOS_TRUSTS }, at: { $gte: sentAt, $lt: event.at }, _id: { $ne: event._id } } as never, { projection: { _id: 1 } });
  return between ? null : { q, by: 'next-message' };
}

/** A short text for the view, or null when it would carry an id or a number in disguise. */
function short(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const t = stripFormat(s).replace(/\s+/g, ' ').trim();
  if (!t || holdsPhone(t) || /\S@\S/.test(t)) return null;
  return Array.from(t).length > ANSWER_TEXT_MAX ? `${cutPoints(t, ANSWER_TEXT_MAX - 1)}…` : t;
}

/** The proposed action's status as the model reads it: asked is waiting, any acting one is done. */
function proposedStatus(status: string | undefined): (typeof PROPOSED_STATUSES)[number] {
  if (status === 'asked') return 'waiting';
  return (PROPOSED_STATUSES as readonly string[]).includes(status ?? '') && status !== 'waiting' && status !== 'done' ? (status as (typeof PROPOSED_STATUSES)[number]) : 'done';
}

/** answers_question (§4.2's view): ids, names and short text only, checked against its closed schema. */
function answersOf(q: QuestionDoc, by: MatchedBy, dir: SendDirectory, action: ActionDoc | null): Record<string, unknown> | null {
  const p = action?.proposed;
  const target = q.targetChatId ? dir.chat(q.targetChatId) : null;
  const a = {
    question_id: q._id,
    ref: q.ref,
    matched_by: by,
    asked_by: q.origin === 'session' ? safeName(dir.session(q.sessionId)?.name) : 'Ottis',
        // A session's words are the session's to read, not the loop's.
    question: q.origin === 'session' ? null : short(q.question),
    target_chat: target ? { id: target._id, name: safeName(target.name) } : null,
    proposed:
      p && q.action
        ? // a session's post is the session's words: never shown to the model (docs/phase-2b.md §6.1).
          { tool: p.tool, to: safeName(p.to?.name), text: p.tool === 'send_message' && action?.sessionId === undefined ? short(p.text) : null, status: proposedStatus(action?.status) }
        : null,
  };
  return isAnswersQuestion(a) ? a : null;
}

// --- The matcher -----------------------------------------------------------------------------------

export function questionMatcher(deps: MatchDeps): MatchQuestion {
  const loadEvent = deps.loadEvent ?? ((db: Db, id: string, directory: Directory, now: Date) => knownEventOf(db, id, { sealKey: deps.sealKey, directory, now }));

  return async ({ db, event, actor, view, now }): Promise<QuestionMatch | null> => {
    const policy = deps.policy.state().snapshot;
    if (!policy) throw new Error('match: no policy'); // intake runs only on a loaded one; it tries again
    const dir = policy.directory as SendDirectory;
    if (!answersHere(event, view, dir) || shadowBarred(deps.send.mode, event)) return null;
    const rows = db.collection<Record<string, unknown>>(ACTIONS);
    const key = { eventId: event._id, toolUseId: ANSWER_ROW };

    let row = (await rows.findOne(key)) as unknown as AnswerRow | null;
    if (!row) {
      const found = await findQuestion(db, event, view, deps.send.mode);
      if (!found) return null;
      const { q, by } = found;
      const action = q.action ? ((await rows.findOne({ eventId: q.action.eventId, toolUseId: q.action.toolUseId }, { projection: { status: 1, proposed: 1, sessionId: 1 } })) as ActionDoc | null) : null;
      const yes = q.origin === 'action' && action !== null && by !== 'next-message' && isBareYes(withoutRef(view.message?.text ?? '', q.ref));
            // A bare no ends a session's post, tied to its question like the yes.
      const no = q.origin === 'action' && action !== null && typeof action.sessionId === 'string' && by !== 'next-message' && isBareNo(withoutRef(view.message?.text ?? '', q.ref));
      const kind: AnswerKind = q.origin === 'session' && typeof q.sessionId === 'string' ? 'session' : yes ? 'yes' : no ? 'no' : 'loop';
      const made: AnswerRow = { ...key, questionId: q._id, by, kind, handled: kind !== 'loop', answersQuestion: answersOf(q, by, dir, action) };
      try {
                // Named by the event as well as keyed by it.
        await rows.insertOne({ _id: `${ANSWER_ROW}:${event._id}`, ...made, tool: 'answer', status: 'matched', at: now, ...shadowStamp(deps.send.mode) } as never);
        row = made;
      } catch (err) {
        if ((err as { code?: unknown }).code !== 11000) throw err;
        row = (await rows.findOne(key)) as unknown as AnswerRow | null; // another intake decided first: its decision stands
        if (!row) throw err;
      }
            // When and by which event it was first answered.
      await db.collection<QuestionDoc>(QUESTIONS).updateOne({ _id: row.questionId, answeredAt: { $exists: false } }, { $set: { answeredAt: now, answeredBy: event._id } });
    }

    if (row.kind === 'session') await passToSession(deps, db, row, event, actor, view, policy, now);
    else if (row.kind === 'yes') await executeYes(deps, loadEvent, db, row, event, view, policy, now);
    else if (row.kind === 'no') await executeNo(deps, db, row, event, actor, view, policy, now);
    return { questionId: row.questionId, handled: row.handled === true, answersQuestion: row.answersQuestion ?? null };
  };
}

/** Claims one effect of this answer on its row: true for the one caller that may run it. */
async function claimStep(db: Db, row: AnswerRow, step: 'acted' | 'replied', now: Date): Promise<boolean> {
  const r = await db
    .collection<Record<string, unknown>>(ACTIONS)
    .updateOne({ eventId: row.eventId, toolUseId: row.toolUseId, [`steps.${step}`]: { $exists: false } }, { $set: { [`steps.${step}`]: now } });
  return r.modifiedCount === 1;
}

/** Answers the owner where the owner wrote, once per event; kept on the answer's row. */
async function reply(deps: MatchDeps, db: Db, row: AnswerRow, event: EventDoc, view: EventView, policy: LoadedPolicy, now: Date, template: string, vars: Record<string, string>): Promise<void> {
  if (!(await claimStep(db, row, 'replied', now))) return;
  await replyCarlos(deps.send, {
    action: { eventId: row.eventId, toolUseId: row.toolUseId },
    answering: { id: event._id, kind: event.kind, chatId: view.chat?.id ?? null, raw: event.raw },
    template,
    vars,
    policy,
    now,
  });
}

/** His words, verbatim: the WhatsApp body as it came, or the talk line. */
function verbatim(event: EventDoc, view: EventView): string {
  if (event.kind === 'wa-message') return asWaRaw(event.raw)?.body ?? view.message?.text ?? '';
  return view.message?.text ?? '';
}

async function passToSession(deps: MatchDeps, db: Db, row: AnswerRow, event: EventDoc, actor: StoredActor, view: EventView, policy: LoadedPolicy, now: Date): Promise<void> {
  const q = await db.collection<QuestionDoc>(QUESTIONS).findOne({ _id: row.questionId });
  if (!q?.sessionId) return;
    // Named by the event: a second intake finds it there.
  const item = {
    _id: `inbox:${sha256(`${event._id}\nanswer`).slice(0, 32)}`,
    sessionId: q.sessionId,
    kind: 'reply',
    at: now,
    readAt: null,
    expiresAt: new Date(now.getTime() + INBOX_UNREAD_MS),
    eventId: event._id,
    questionId: q._id,
    ref: q.ref,
    from: { kind: actor.trust },
    time: view.time_local,
    text: verbatim(event, view),
  };
  const dir = policy.directory as SendDirectory;
  const session = safeName(dir.session(q.sessionId)?.name) ?? 'a session';
    // Not passed on: a secret stays with the owner (the item is never written).
  if (hasSecrets(item.text)) return reply(deps, db, row, event, view, policy, now, 'That looked like a secret; it was not passed to {session}.', { session });
  try {
    await db.collection<{ _id: string }>(INBOX).insertOne(item);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err;
  }
  await reply(deps, db, row, event, view, policy, now, 'Passed to {session}.', { session });
}

const PLAIN = /^[a-z0-9][a-z0-9:. -]{0,59}$/i;
const plain = (s: unknown): string | null => (typeof s === 'string' && PLAIN.test(s) && !holdsPhone(s) ? s : null);
const notAllowedReason = (message: string): string => plain(/^Not allowed: (.+)\.$/.exec(message)?.[1]) ?? 'no rule allows it';

/** What a yes is told about an action that is not (or no longer) waiting for it. */
function byStatus(a: ActionDoc | null, dir: Directory): { template: string; vars: Record<string, string> } {
  switch (a?.status) {
    case 'held':
      return a.heldUntil instanceof Date
        ? { template: 'Held until {until}: the message to {chat} goes then if the rules allow it.', vars: { until: localTime(a.heldUntil, timeZoneOf(dir)) } }
        : { template: 'Held: the message to {chat} goes when the rules allow it.', vars: {} };
    case 'expired':
      return { template: 'Expired: nothing was sent to {chat}.', vars: {} };
    case 'refused':
      return { template: 'Refused: {reason}.', vars: { reason: plain(a.code) ?? 'no rule allows it' } };
    case 'rejected':
      if (a.rejectedVia === 'question') return { template: 'Cancelled: nothing was sent to {chat}.', vars: {} };
      return { template: 'Refused in the panel: nothing was sent to {chat}.', vars: {} };
    case 'checking':
      return { template: 'Being decided now: Q-{ref}.', vars: {} };
    case 'awaiting-approval':
      return { template: 'It waits in the panel: Q-{ref} needs your approval there.', vars: {} };
    case 'unknown':
            // It may have gone out: the unknown-outcome sweep checks it, never sends it again.
      return { template: 'It may have gone to {chat}; it is being checked.', vars: {} };
    default:
            // It acted already.
      return { template: 'Already done: Q-{ref} was answered.', vars: {} };
  }
}

async function executeYes(
  deps: MatchDeps,
  loadEvent: NonNullable<MatchDeps['loadEvent']>,
  db: Db,
  row: AnswerRow,
  event: EventDoc,
  view: EventView,
  policy: LoadedPolicy,
  now: Date,
): Promise<void> {
  const q = await db.collection<QuestionDoc>(QUESTIONS).findOne({ _id: row.questionId });
  const key = q?.action;
  if (!q || !key) return;
    // One yes per event: a second intake of the same event does nothing more.
  if (!(await claimStep(db, row, 'acted', now))) return;
  const rows = db.collection<Record<string, unknown>>(ACTIONS);
    // The Stop switch off: this yes is used up, the action keeps waiting, and the owner is told once in the talk thread.
  if (!(await ottisRunning(() => db))) {
    await rows.updateOne({ eventId: row.eventId, toolUseId: row.toolUseId }, { $set: { outcome: 'stopped' } });
    if (await claimStep(db, row, 'replied', now)) {
      await postTalk(db, { eventId: event._id, kind: 'notice', text: `Ottis is stopped; your yes to Q-${q.ref} was not used. Reply again once it runs.`, at: now }).catch(() => undefined);
    }
    return;
  }
  const actionOf = async () => (await rows.findOne({ eventId: key.eventId, toolUseId: key.toolUseId }, { projection: { status: 1, proposed: 1, heldUntil: 1, code: 1, sessionId: 1, rejectedVia: 1 } })) as ActionDoc | null;
  const action = await actionOf();
  const chat = safeName(action?.proposed?.to?.name) ?? UNKNOWN_CHAT;
  const dir = policy.directory as Directory;
  const say = (template: string, vars: Record<string, string> = {}) => reply(deps, db, row, event, view, policy, now, template, { ref: q.ref, chat, ...vars });
  const tell = (a: ActionDoc | null) => {
    const m = byStatus(a, dir);
    return say(m.template, m.vars);
  };
    // Not waiting for this yes: it acted, expired, or waits elsewhere.
  if (action?.status !== 'asked') return tell(action);
  const original = await loadEvent(db, key.eventId, dir, now);
  if (!original) {
    await rows.updateOne({ eventId: row.eventId, toolUseId: row.toolUseId }, { $set: { outcome: 'no-event' } });
    return say('Not sent to {chat}: the message it answered can no longer be read.');
  }
  const entry = { at: now, type: 'action.redecided' as const, eventId: key.eventId, toolUseId: key.toolUseId, by: 'question', refId: q._id, answerEventId: event._id };
  let out: Awaited<ReturnType<typeof redecide>>;
  try {
    out = await redecide(deps.send, { action: key, event: original, as: { mode: 'carlos', questionId: q._id }, policy, now });
  } catch {
        // It may have acted: checked by the unknown-outcome sweep, never tried again here.
    await deps.audit({ ...entry, actor: null, verdict: null, ruleId: null, outcome: 'error', error: 'unavailable', targetChatId: null, messageIds: [] }).catch(() => undefined);
    await rows.updateOne({ eventId: row.eventId, toolUseId: row.toolUseId }, { $set: { outcome: 'thrown' } }).catch(() => undefined);
    return say('It may have gone to {chat}; it is being checked.');
  }
  const r = out.result;
  await deps.audit({
    ...entry,
    actor: out.audit?.actor ?? null,
    verdict: out.audit?.verdict ?? null,
    ruleId: out.audit?.ruleId ?? null,
    outcome: auditOutcome(r, out.audit),
    error: r.is_error ? r.content.error : null,
    targetChatId: out.audit?.targetChatId ?? null,
    messageIds: out.audit?.messageIds ?? [],
  });
  const status = r.is_error ? null : r.content.status;
  await rows.updateOne({ eventId: row.eventId, toolUseId: row.toolUseId }, { $set: { outcome: r.is_error ? r.content.error : out.audit?.drafted ? 'drafted' : String(status) } });
    // sent, sent_to_panel, or awaiting_approval: its status says what came of it.
  if (status === 'held') return tell(await actionOf());
  if (status === 'unknown') return say('It may have gone to {chat}; it is being checked.');
  if (!r.is_error) return;
    // Another redecide took it first, or it stopped waiting in between.
  if (r.content.error === 'unavailable' && r.content.message === NOT_WAITING_MESSAGE) return tell(await actionOf());
  if (r.content.error === 'not-allowed') return say('Not sent to {chat}: {reason}.', { reason: notAllowedReason(r.content.message) });
  return say('Not sent to {chat}: {reason}.', { reason: r.content.error });
}

/** A bare no to a session's post: asked -> rejected through the action's own status claim, once per event. */
async function executeNo(deps: MatchDeps, db: Db, row: AnswerRow, event: EventDoc, actor: StoredActor, view: EventView, policy: LoadedPolicy, now: Date): Promise<void> {
  const q = await db.collection<QuestionDoc>(QUESTIONS).findOne({ _id: row.questionId });
  const key = q?.action;
  if (!q || !key) return;
  const rows = db.collection<Record<string, unknown>>(ACTIONS);
  const actionOf = async () => (await rows.findOne({ eventId: key.eventId, toolUseId: key.toolUseId }, { projection: { status: 1, proposed: 1, heldUntil: 1, code: 1, sessionId: 1, rejectedVia: 1, rejectedByEvent: 1 } })) as ActionDoc | null;
  const dir = policy.directory as SendDirectory;
  const before = await actionOf();
  const chat = safeName(before?.proposed?.to?.name) ?? UNKNOWN_CHAT;
  const session = safeName(dir.session(before?.sessionId ?? q.sessionId)?.name) ?? 'a session';
    // With Ottis stopped the owner is told in the talk thread, as for a yes.
  const say = async (template: string, vars: Record<string, string>) => {
    const all: Record<string, string> = { ref: q.ref, chat, session, ...vars };
    const text = template.replace(/\{(\w+)\}/g, (_m, k: string) => all[k] ?? '');
    if (await ottisRunning(() => db)) return reply(deps, db, row, event, view, policy, now, template, all);
    if (await claimStep(db, row, 'replied', now)) await postTalk(db, { eventId: event._id, kind: 'notice', text, at: now }).catch(() => undefined);
  };
  const won = await rows.updateOne(
    { eventId: key.eventId, toolUseId: key.toolUseId, status: 'asked', questionId: q._id, sessionId: { $exists: true } } as never,
    { $set: { status: 'rejected', rejectedAt: now, rejectedVia: 'question', rejectedByEvent: event._id } },
  );
  if (won.modifiedCount !== 1) {
        // A retry of this very event goes on; any other event is told the status.
    const now2 = await actionOf();
    if (!(now2?.status === 'rejected' && now2.rejectedByEvent === event._id)) {
      const m = byStatus(now2, dir);
      return say(m.template, m.vars);
    }
  }
    // The audit entry and the confirmation are each claimed once on the answer row.
  if (await claimStep(db, row, 'acted', now)) {
    const written = await deps
      .audit({ at: now, type: 'action.rejected', eventId: key.eventId, toolUseId: key.toolUseId, by: 'question', refId: q._id, answerEventId: event._id, actor: auditActor(actor as never) })
      .catch(() => 'failed');
    if (written !== 'written') await deps.send.raise('tools.audit-failed', { code: 'action.rejected' }).catch(() => false);
  }
  await rows.updateOne({ eventId: row.eventId, toolUseId: row.toolUseId }, { $set: { outcome: 'rejected' } });
  return say('Not sent: the post from {session} to {chat}.', {});
}
