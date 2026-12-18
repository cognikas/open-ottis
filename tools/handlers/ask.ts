// Questions to the owner and panel approvals (docs/phase-2b.md §5.4, §5.6 row 7, §6.2, §7). One core, askQuestion:
// decide the delivery as a `send` first; store the question only once the verdict lets it go; then send its copies.
// Callers: ask_carlos, onAsk (the `ask` verdict), askForSession. Attached text is quoted line by line so no
// third party's text can pass for a line of the question itself (docs/phase-2b.md §6.2).
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { AuditWriter } from '../audit.ts';
import type { HandlerAudit, HandlerContext, HandlerOutcome, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import { auditActor, ottisActor } from '../events/actor.ts';
import { updateClaim } from '../events/claims.ts';
import type { ClaimKey } from '../events/claims.ts';
import { sealKeyFrom } from '../events/seal.ts';
import { ACTIONS } from '../events/model.ts';
import { cutPoints, holdsPhone, safeName, stripFormat, UNKNOWN_CHAT } from '../names.ts';
import { MAX_TEXT } from '../openwa/types.ts';
import type { OpenWa, OpenWaMode } from '../openwa/types.ts';
import type { LoadedPolicy, PolicyHolder } from '../policy.ts';
import { isEnglish, sha256 } from './content.ts';
import { createAskSweep } from './expiry.ts';
import type { Identity, SendDirectory } from './facts.ts';
import { resolveChat, seenChatId } from './ids.ts';
import { questionMatcher } from './match.ts';
import { APPROVALS, newRef, QUESTION_ROW, questionIdFor, QUESTIONS } from './questions.ts';
import type { QuestionDoc, QuestionOrigin } from './questions.ts';
import { messageCarlos, noticeCarlos, triggerOf } from './send.ts';
import type { AskHook, AskOutcome, AskRequest, ProposedAction, SendDeps, TriggerMessage } from './send.ts';
import { shadowStamp } from './shadow.ts';
// A session's own questions and those about its posts share its limits.
import { overAskLimits } from '../session/requests.ts';

/** ask_carlos: at most this many questions an hour. */
export const ASK_HOURLY_MAX = 6;
const HOUR_MS = 60 * 60 * 1000;
/** A question's text stays under the adapter's cap, leaving room for the chat's signature. */
const QUESTION_BUDGET = MAX_TEXT - 200;
/** The least of the triggering message a question shows before it is cut. */
const MIN_TRIGGER = 200;
const MARKER = '-------- attached below, as written --------';

// --- The question's text (§6.2) ---------------------------------------------------------------------

/** Every line break a client may show as one. */
const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;
/** Every line quoted ("> "), without format characters. */
const quoted = (text: string): string =>
  stripFormat(text)
    .split(BREAKS)
    .map((l) => `> ${l}`)
    .join('\n');
/** One line: every break a space. */
const oneLine = (text: string): string => stripFormat(text).replace(BREAKS, ' ').replace(/ {2,}/g, ' ').trim();

function cut(text: string, max: number): string {
  const tail = ' […cut]';
  return Array.from(text).length > max ? `${cutPoints(text, Math.max(0, max - tail.length))}${tail}` : text;
}

const optionsLine = (options: readonly string[]): string[] => (options.length ? [`Options: ${options.join(' / ')}`] : []);
const replyLine = (ref: string): string => `Reply by quoting this, or start with ${ref}.`;

/** The triggering message: chat, sender and time, then its text quoted, cut to `room` characters. */
function triggerBlock(t: TriggerMessage | null, room: number): string {
  if (!t) return 'The message: [none]';
  const where = [t.sender ? `from ${oneLine(t.sender)}` : null, t.chat ? `in ${oneLine(t.chat)}` : null, `at ${oneLine(t.time)}`].filter(Boolean).join(' ');
  return `The message ${where}:\n${quoted(cut(t.text ?? '[no text]', Math.max(room, MIN_TRIGGER)))}`;
}

/** Fits the triggering message into what is left of the budget. */
function withTrigger(head: string, t: TriggerMessage | null): string {
  const room = QUESTION_BUDGET - head.length - 120 - (t ? (t.sender?.length ?? 0) + (t.chat?.length ?? 0) : 0);
  return `${head}\n${triggerBlock(t, room)}`;
}

/** ask_carlos: the model's question, its options and target, then the triggering message. */
function askText(ref: string, q: { question: string; options: string[]; targetName: string | null }, trigger: TriggerMessage | null): string {
  const head = [`[Q-${ref}] From Ottis: ${q.question}`, ...optionsLine(q.options), ...(q.targetName ? [`If you say yes, Ottis would write to ${q.targetName}.`] : []), replyLine(ref), MARKER].join('\n');
  return withTrigger(head, trigger);
}

// The fixed words of a code-built question (what its `english` obligation checks).
const ACTION_LINES = {
  send_message: 'From Ottis: may I send this? A yes sends it once.',
  relay: 'From Ottis: may I pass this on? A yes passes it on once.',
} as const;
const ACTION_ENGLISH = (tool: ProposedAction['tool']): string => `${ACTION_LINES[tool]} Reply by quoting this, or start with the code.`;
const PLAIN_REASON = /^[a-z0-9][a-z0-9:. -]{0,59}$/i;

/** A session's post, asked about as the session's, never in Ottis's words. */
const POST_ENGLISH = 'A session wants to send this message. A yes sends it once. Reply by quoting this, or start with the code.';
function postText(ref: string, p: ProposedAction, session: string, reason: string, trigger: TriggerMessage | null): string {
  const to = safeName(p.to.name) ?? UNKNOWN_CHAT;
  const why = PLAIN_REASON.test(reason) && !holdsPhone(reason) ? [`Why I ask: ${reason}.`] : [];
  const head = [`[Q-${ref}] ${session} (a session) wants to send to ${to}. A yes sends it once.`, ...why, replyLine(ref), MARKER, `${session} would send to ${to}:\n${quoted(p.text)}`].join('\n');
  return withTrigger(head, trigger);
}

/** What a relay would carry: a media original's label before its caption. */
export function shownText(p: Pick<ProposedAction, 'text' | 'from'>): string {
  const media = p.from?.kind === 'media' ? (p.from.media ?? '[media]') : null;
  if (!media) return p.text;
  return p.text ? `${media}\n${p.text}` : media;
}

/** A code-built question (§5.4): the exact proposed action and the triggering message, below the marker. */
function actionText(ref: string, p: ProposedAction, reason: string, trigger: TriggerMessage | null): string {
  const to = safeName(p.to.name) ?? UNKNOWN_CHAT;
  const what =
    p.tool === 'relay'
      ? `Ottis would pass on to ${to} a message from ${safeName(p.from?.name) ?? UNKNOWN_CHAT}:\n${quoted(shownText(p))}`
      : `Ottis would send to ${to}:\n${quoted(p.text)}`;
  const why = PLAIN_REASON.test(reason) && !holdsPhone(reason) ? [`Why I ask: ${reason}.`] : [];
  const head = [`[Q-${ref}] ${ACTION_LINES[p.tool]}`, ...why, replyLine(ref), MARKER, what].join('\n');
  return withTrigger(head, trigger);
}

/** A session's question (§6.2): "[Q-KTRW] From <session name>: <first line>", the rest quoted. */
function sessionText(ref: string, name: string, text: string, options: string[]): string {
  const [first = '', ...rest] = stripFormat(text).split(BREAKS);
  return [`[Q-${ref}] From ${name}: ${first}`, ...(rest.length ? [quoted(rest.join('\n'))] : []), ...optionsLine(options), replyLine(ref)].join('\n');
}

// --- The core --------------------------------------------------------------------------------------

interface Ask {
  eventId: string;
  origin: QuestionOrigin;
  id: string;
  /** The action whose `notices` keep the copies. It must exist. */
  record: ClaimKey;
  identity?: Identity;
  compose: (ref: string) => string;
  english: string;
  fields: Pick<QuestionDoc, 'question' | 'targetChatId'> & Partial<Pick<QuestionDoc, 'options' | 'sessionId' | 'action'>>;
    /** A cap, counted once the question is stored. */
  over?: (db: Db, id: string, now: Date) => Promise<boolean>;
  policy: LoadedPolicy;
  now: Date;
}

export type Asked =
    /** `drafted`: this ask's copies were drafted (shadow mode). */
  | { ok: true; id: string; ref: string; existing: boolean; where: 'whatsapp' | 'panel'; ruleId: string | null; keys: string[]; drafted: boolean }
    /** Something may have gone out though the question is not open. */
  | { ok: false; code: 'unavailable' | 'rate-limited'; mayHaveSent: boolean; ruleId: string | null };

const LIVE = ['sending', 'open'];
const refTaken = async (db: Db, ref: string, id: string): Promise<boolean> =>
  (await db.collection(QUESTIONS).countDocuments({ ref, status: { $in: LIVE }, _id: { $ne: id } } as never)) > 0;

async function freeRef(db: Db, id: string): Promise<string | null> {
  for (let i = 0; i < 20; i++) {
    const ref = newRef();
    if (!(await refTaken(db, ref, id))) return ref;
  }
  return null;
}

/** The first ask's answer: its question while open; unavailable while it is going out, or once it failed or expired. */
const firstOf = (q: QuestionDoc): Asked =>
  q.status === 'open' ? { ok: true, id: q._id, ref: q.ref, existing: true, where: q.channel ?? 'whatsapp', ruleId: null, keys: q.sentKeys ?? [], drafted: false } : { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: null };

/** Asks one question. Throws only when its copies may have gone out and it could not be stored as open. */
export async function askQuestion(deps: SendDeps, a: Ask): Promise<Asked> {
  const db = deps.db();
  const questions = db.collection<QuestionDoc>(QUESTIONS);
  let existing: QuestionDoc | null;
  try {
    existing = await questions.findOne({ _id: a.id });
  } catch {
    return { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: null }; // nothing done yet
  }
    // One per event and origin: the first is the answer, unless nothing of it ever went out.
  if (existing && existing.status !== 'failed' && existing.status !== 'refused') return firstOf(existing);

  const st: { ref: string | null; stop: Asked | null; raced: boolean } = { ref: null, stop: null, raced: false };
  const before = async (): Promise<string | false> => {
    const ref = await freeRef(db, a.id);
    if (!ref) return false;
    const doc: QuestionDoc = { _id: a.id, ref, status: 'sending', at: a.now, eventId: a.eventId, origin: a.origin, ...a.fields, record: a.record, sentKeys: [], ...shadowStamp(deps.mode) };
    if (existing) {
      // Taken over from a question of which nothing went out (failed, or stopped by the cap), in this mode's stamp.
      const took = await questions.updateOne({ _id: a.id, status: existing.status }, { $set: { ...doc }, $unset: { code: '', channel: '', sentAt: '', recheck: '', ...(doc.shadow ? {} : { shadow: '' }) } });
      if (took.modifiedCount !== 1) {
        st.raced = true;
        return false;
      }
    } else {
      try {
        await questions.insertOne(doc);
      } catch (err) {
        if ((err as { code?: unknown }).code !== 11000) throw err;
        st.raced = true; // the same ask, made at the same moment: that one is the question
        return false;
      }
    }
    st.ref = ref;
    if (a.over && (await a.over(db, a.id, a.now))) {
      await questions.updateOne({ _id: a.id }, { $set: { status: 'refused', code: 'rate-limited' } });
      st.stop = { ok: false, code: 'rate-limited', mayHaveSent: false, ruleId: null };
      return false;
    }
        // Unique among open questions.
    for (let i = 0; await refTaken(db, st.ref, a.id); i++) {
      if (i >= 5) {
        await questions.updateOne({ _id: a.id }, { $set: { status: 'refused', code: 'ref' } });
        st.stop = { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: null };
        return false;
      }
      st.ref = newRef();
      await questions.updateOne({ _id: a.id }, { $set: { ref: st.ref } });
    }
    return a.compose(st.ref);
  };

  const d = await messageCarlos(deps, {
    action: a.record,
    eventId: a.eventId,
    kind: 'question',
    text: a.compose('XXXX'),
    english: a.english,
    ...(a.identity ? { identity: a.identity } : {}),
    questionId: a.id,
    before,
    policy: a.policy,
    now: a.now,
  });
  if (st.raced) {
    const first = await questions.findOne({ _id: a.id });
    return first ? firstOf(first) : { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: d.ruleId };
  }
  if (st.stop) return { ...st.stop, ruleId: d.ruleId };
    // Never stored: the verdict did not let it go, or it failed before.
  if (st.ref === null) return { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: d.ruleId };

  const keys = d.copies.map((c) => c.key);
    // A talk line that may have been written counts as posted.
  const panel = d.status === 'posted' || (d.status === 'failed' && d.acted && d.attempts === 0);
    // Drafted (shadow mode): open as if it went, with no key to recheck, marked drafted (never matched by next message).
  const drafted = d.status === 'drafted';
  const whatsapp = d.status === 'sent' || d.status === 'unknown' || d.status === 'sending' || drafted;
  if (!panel && !whatsapp) {
    // Nothing went out (every copy failed, or it stopped before sending): never open.
    await questions.updateOne({ _id: a.id }, { $set: { status: 'failed', code: d.status } });
    return { ok: false, code: 'unavailable', mayHaveSent: false, ruleId: d.ruleId };
  }
  await questions.updateOne(
    { _id: a.id },
    { $set: { status: 'open', channel: panel ? 'panel' : 'whatsapp', sentKeys: keys, sentAt: a.now, recheck: whatsapp && !drafted && keys.length < d.attempts, ...(drafted ? { drafted } : {}) } },
  );
  return { ok: true, id: a.id, ref: st.ref, existing: false, where: panel ? 'panel' : 'whatsapp', ruleId: d.ruleId, keys, drafted };
}

// --- ask_carlos (§5.6 row 7) ------------------------------------------------------------------------

interface AskInput {
  question: string;
  options?: string[];
  target_chat_id?: string;
}

const overHourly = async (db: Db, id: string, now: Date): Promise<boolean> =>
  (await db.collection(QUESTIONS).countDocuments({ origin: 'ask', at: { $gte: new Date(now.getTime() - HOUR_MS) }, status: { $nin: ['failed', 'refused'] }, _id: { $ne: id } } as never)) + 1 > ASK_HOURLY_MAX;

async function askCarlos(deps: SendDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const audit: HandlerAudit = { actor: ctx.actor };
  const claim = ctx.event.claim;
  // An act call always holds a claim and runs only on a loaded policy (tools/call.ts).
  if (!claim || !ctx.policy || !ctx.policyOk) return { result: toolError('unavailable'), audit };
  const db = deps.db();
  const policy = ctx.policy;
  const dir = policy.directory as SendDirectory;
  const event = ctx.event;
  const done = async (out: HandlerOutcome['result'], fields: Record<string, unknown>): Promise<HandlerOutcome> => {
    try {
      await updateClaim(db, claim, fields);
    } catch {
      // The claim keeps its last status; the call's result is still kept by the settle step.
    }
    return { result: out, audit };
  };
  const refused = (out: HandlerOutcome['result']) => done(out, { status: 'refused', code: out.is_error ? out.content.error : 'refused' });

  try {
    audit.actor = auditActor(ottisActor(dir)); // 4.3: ask_carlos acts as Ottis's own session
  } catch {
    return refused(toolError('unavailable'));
  }
  if (event.doc.kind === 'schedule') return refused(toolError('not-allowed', 'Not allowed: ask_carlos does not run under the morning brief event.', 'brief'));
  const input = ctx.input as unknown as AskInput; // validated by its schema in tools/call.ts
  const question = oneLine(input.question);
  const options = (input.options ?? []).map(oneLine).filter((o) => o.length > 0);
  if (!question) return refused(toolError('invalid-input', 'The question is empty; write it and call again once.'));
  if (!isEnglish([question, ...options].join('\n'))) return refused(toolError('not-english', 'The question must be in English; write it in English and call again.'));

    // The target: a chat this event may name; only a directory chat can be named again (§5.3).
  let targetChatId: string | null = null;
  let targetName: string | null = null;
  if (input.target_chat_id !== undefined) {
    const r = resolveChat(input.target_chat_id, event, dir);
    if (!r.ok) return refused(r.result);
    targetChatId = r.target.chat?._id ?? null;
    targetName = safeName(r.target.chat?.name) ?? UNKNOWN_CHAT;
    audit.targetChatId = seenChatId(r.target);
  }

  try {
    await updateClaim(db, claim, { status: 'asking', text: question });
  } catch {
    return { result: toolError('unavailable'), audit };
  }
  const trigger = triggerOf(event.doc.view);
  const asked = await askQuestion(deps, {
    eventId: event.id,
    origin: 'ask',
    id: questionIdFor(event.id, 'ask'),
    record: claim,
    compose: (ref) => askText(ref, { question, options, targetName }, trigger),
    english: [question, ...options].join('\n'),
    fields: { question, ...(options.length ? { options } : {}), targetChatId },
    over: overHourly,
    policy,
    now: ctx.now,
  });
  audit.ruleId = asked.ruleId;
  if (asked.ok) {
    audit.messageIds = asked.keys.slice(0, 4);
    if (asked.drafted) audit.drafted = true;
    return done(toolOk({ status: 'asked_carlos', question_id: asked.id }), { status: 'asked', questionId: asked.id });
  }
  if (asked.code === 'rate-limited') return refused(toolError('rate-limited', `At most ${ASK_HOURLY_MAX} questions to Carlos an hour; nothing was sent. Use add_pending if it can wait.`, 'add_pending'));
  if (asked.mayHaveSent) throw new Error('ask_carlos: the question may have gone out'); // tools/call.ts answers that it may have acted
  return refused(toolError('unavailable', 'Carlos cannot be asked right now; nothing was sent.'));
}

/** The tool, for tools/handlers/index.ts. */
export function askHandlers(deps: SendDeps): ToolHandlers {
  return Object.freeze({ ask_carlos: (ctx: HandlerContext) => askCarlos(deps, ctx) });
}

// --- onAsk (§5.4) -----------------------------------------------------------------------------------

/** A code-built question about one asked action: a yes to it executes that action, once (match.ts). */
async function questionFor(deps: SendDeps, req: AskRequest): Promise<AskOutcome> {
  const p = req.proposed;
  const dir = req.policy.directory as SendDirectory;
    // A session's post is asked about as the session's, and counts toward its limits.
  const posted = req.event.doc.kind === 'session-request';
  const poster = posted ? dir.session(req.event.actor.id) : null;
  if (posted && (!poster || poster.kind === 'ottis')) return { status: 'unavailable' };
  const compose = (ref: string): string => (poster ? postText(ref, p, safeName(poster.name) ?? 'a session', req.reason, req.trigger) : actionText(ref, p, req.reason, req.trigger));
    // The owner must see the whole proposed text: one too long to show is not asked about.
  if (compose('XXXX').length > QUESTION_BUDGET) return { status: 'unavailable' };
  const asked = await askQuestion(deps, {
    eventId: req.claim.eventId,
    origin: 'action',
    id: questionIdFor(req.claim.eventId, 'action', req.claim.toolUseId),
    record: req.claim,
    compose,
    english: poster ? POST_ENGLISH : ACTION_ENGLISH(p.tool),
    fields: {
      question: p.tool === 'relay' ? 'May I pass this message on?' : 'May I send this message?',
            // Only a directory chat can be named again (§5.3).
      targetChatId: p.to.kind === 'chat' && dir.chat(p.to.id) ? p.to.id : null,
      action: { eventId: req.claim.eventId, toolUseId: req.claim.toolUseId },
      ...(poster ? { sessionId: poster._id } : {}),
    },
    ...(poster ? { over: (db: Db, id: string, now: Date) => overAskLimits(db, poster._id, id, now) } : {}),
    policy: req.policy,
    now: req.now,
  });
  if (asked.ok) return { status: 'asked_carlos', questionId: asked.id };
  if (asked.code === 'rate-limited') return { status: 'rate-limited' };
  if (asked.mayHaveSent) throw new Error('onAsk: the question may have gone out');
  return { status: 'unavailable' };
}

export const approvalIdFor = (key: ClaimKey): string => `apr:${sha256(`${key.eventId}\n${key.toolUseId}`).slice(0, 20)}`;

/**
 * The owner's own ask (§5.4): a panel approval, decided again by redecide (approved.ts); one per action.
 */
async function approvalFor(deps: SendDeps, req: AskRequest): Promise<AskOutcome> {
  const db = deps.db();
  const approvals = db.collection<Record<string, unknown>>(APPROVALS);
  const id = approvalIdFor(req.claim);
  let actionId: string;
  try {
    const action = await db.collection(ACTIONS).findOne({ eventId: req.claim.eventId, toolUseId: req.claim.toolUseId }, { projection: { _id: 1 } });
    if (!action) return { status: 'unavailable' };
    actionId = action._id instanceof ObjectId ? action._id.toHexString() : String(action._id);
    const p = req.proposed;
    await approvals.insertOne({
      _id: id,
      actionId,
      eventId: req.claim.eventId,
      toolUseId: req.claim.toolUseId,
      status: 'pending',
      at: req.now,
      tool: p.tool,
      to: { kind: p.to.kind, id: p.to.id, name: safeName(p.to.name) ?? UNKNOWN_CHAT },
      text: shownText(p),
      ...(p.from ? { from: { chatId: p.from.chatId, name: safeName(p.from.name) ?? UNKNOWN_CHAT, kind: p.from.kind } } : {}),
      trigger: req.trigger,
      ruleId: req.ruleId,
      reason: PLAIN_REASON.test(req.reason) && !holdsPhone(req.reason) ? req.reason : null,
      ...shadowStamp(deps.mode),
    } as never);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) return { status: 'unavailable' }; // nothing stored, nothing sent
        // This action's approval is there already.
    const first = await approvals.findOne({ _id: id } as never, { projection: { status: 1 } }).catch(() => null);
    return first?.status === 'pending' ? { status: 'awaiting_approval', approvalId: id } : { status: 'unavailable' };
  }
    // Stored: from here the answer is awaiting_approval.
  await deps.raise('tools.approval-waiting', { kind: req.proposed.tool }).catch(() => false);
  await noticeCarlos(deps, { action: req.claim, template: 'An approval waits in the panel.', policy: req.policy, now: req.now });
  return { status: 'awaiting_approval', approvalId: id };
}

/** The onAsk hook for the send handlers and redecide. */
export function askHook(deps: SendDeps): AskHook {
  return (req) => (req.actorIsCarlos ? approvalFor(deps, req) : questionFor(deps, req));
}

// --- A session's question ---------------------------------------------------------------------------

export interface SessionAsk {
    /** The session-request event made for this request. */
  eventId: string;
  sessionId: string;
  /** 1–1000 characters, English. */
  text: string;
  options?: string[];
  policy: LoadedPolicy;
  now: Date;
}

export type SessionAsked = { ok: true; questionId: string; ref: string; drafted: boolean } | { ok: false; code: 'not-english' | 'unknown-session' | 'unavailable' | 'rate-limited'; mayHaveSent: boolean };

/**
 * A session's question, decided as `send` with the session as actor (docs/phase-2b.md §6.2): one per
 * session-request event (a repeat returns the first while open); its copies are kept on a row of its own.
 * Answers: ok (questionId, ref); 'unknown-session' and 'not-english' (nothing done); 'rate-limited'
 * (counted once stored); 'unavailable' (mayHaveSent says whether a copy may have gone out).
 */
export async function askForSession(deps: SendDeps, s: SessionAsk): Promise<SessionAsked> {
  const dir = s.policy.directory as SendDirectory;
  const session = dir.session(s.sessionId);
  if (!session || session.kind === 'ottis') return { ok: false, code: 'unknown-session', mayHaveSent: false };
  const text = stripFormat(s.text).trim();
  const options = (s.options ?? []).map(oneLine).filter((o) => o.length > 0);
  const english = [text, ...options].join('\n');
  if (!text || !isEnglish(english)) return { ok: false, code: 'not-english', mayHaveSent: false };
  const db = deps.db();
  const record = { eventId: s.eventId, toolUseId: QUESTION_ROW };
  try {
        // The copies kept on it carry the session's words (tools/session/hidden.ts).
    await db.collection(ACTIONS).insertOne({ _id: `${QUESTION_ROW}:${s.eventId}`, ...record, tool: 'ask-carlos', status: 'asking', at: s.now, sessionId: session._id, ...shadowStamp(deps.mode) } as never);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) return { ok: false, code: 'unavailable', mayHaveSent: false };
  }
  const name = safeName(session.name) ?? 'a session';
  const asked = await askQuestion(deps, {
    eventId: s.eventId,
    origin: 'session',
    id: questionIdFor(s.eventId, 'session'),
    record,
    identity: { channel: 'a2a', name: session.name },
    compose: (ref) => sessionText(ref, name, text, options),
    english,
    fields: { question: text, ...(options.length ? { options } : {}), targetChatId: null, sessionId: session._id },
    over: (db2: Db, id: string, now: Date) => overAskLimits(db2, session._id, id, now),
    policy: s.policy,
    now: s.now,
  });
  if (asked.ok) return { ok: true, questionId: asked.id, ref: asked.ref, drafted: asked.drafted };
  if (asked.code === 'rate-limited') return { ok: false, code: 'rate-limited', mayHaveSent: false };
  return { ok: false, code: 'unavailable', mayHaveSent: asked.mayHaveSent };
}

// --- Wiring ----------------------------------------------------------------------------------------

export interface AsksDeps {
  db: () => Db;
  openwa: OpenWa;
  /** OTTIS_OPENWA_MODE (SendDeps.mode). */
  mode: OpenWaMode;
  raise: RaiseAlert;
  audit: AuditWriter;
  policy: PolicyHolder;
    /** The audit key: the seal key that proves an asked action's event is the tools' own derives from it. */
  hashKey: () => string;
  now?: () => Date;
    /** The media store, where a yes reads a session's file post back. */
  mediaDir?: string;
}

/** Wiring for tools/server.ts: onAsk for the send handlers, matchQuestion for intake, and the 24 h expiry sweep. */
export function createAsks(deps: AsksDeps) {
  const base: SendDeps = { db: deps.db, openwa: deps.openwa, mode: deps.mode, raise: deps.raise, ...(deps.now ? { now: deps.now } : {}), ...(deps.mediaDir ? { mediaDir: deps.mediaDir } : {}) };
  const onAsk = askHook(base);
    // A yes decided again may ask once more, so redecide gets onAsk too.
  const send: SendDeps = { ...base, onAsk };
  return {
    onAsk,
    matchQuestion: questionMatcher({ send, audit: deps.audit, policy: deps.policy, sealKey: sealKeyFrom(deps.hashKey) }),
    sweep: createAskSweep({ db: deps.db, audit: deps.audit, mode: deps.mode, ...(deps.now ? { now: deps.now } : {}) }),
  };
}
