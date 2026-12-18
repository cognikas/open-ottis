// send_message and relay (docs/phase-2b.md §5.2 to §5.7). Every call passes, in §5.2's order: ids (ids.ts), guard
// (guard.ts), content (secrets, no-leak, duplicates and rates, lengths), engine (sendRequest/relayRequest on
// code-computed facts, decide() on ctx.policy), then the verdict (allow: obligations, then the send; hold;
// tell-in-session; not-allowed; ask: onAsk). Acting identity per §4.3. Every obligation accepted is enforced;
// an unknown one refuses the action (fail closed).
// The action is on record before anything goes out; nothing is retried (outcome.ts checks an unknown outcome
// once). A failure before the first send answers "nothing was done"; after it, the error propagates.
// An asked or held action keeps `proposed` and its acting identity; redecide() runs the same steps again
// without the recipient guard. Notices to the owner go the same decided way, kept in the action's `notices`.
import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import { decide, relayRequest, resolveActor, sendRequest } from 'ottis/rules';
import type { HandlerAudit, HandlerOutcome, ToolHandler, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import type { ToolErrorCode, ToolResult } from '../errors.ts';
import type { ToolName } from '../defs/index.ts';
import { auditActor, isCarlosTrust, ottisActor } from '../events/actor.ts';
import { carlosUserId, idForms } from '../events/carlos.ts';
import type { Actor } from '../events/actor.ts';
import { updateClaim } from '../events/claims.ts';
import type { ClaimKey } from '../events/claims.ts';
import { ACTIONS, DAY_MS, localTime, MAX_FUTURE_MS, timeZoneOf } from '../events/model.ts';
import type { EventKind, KnownDoc, KnownEvent } from '../events/model.ts';
import { holdsPhone, isExcludedSender, safeName, UNKNOWN_CHAT } from '../names.ts';
import { HISTORY_WINDOW, MAX_TEXT, OpenWaError } from '../openwa/types.ts';
import type { OpenWa, OpenWaMode, SendResult, WaMessage } from '../openwa/types.ts';
import type { LoadedPolicy } from '../policy.ts';
import type { RaiseAlert } from '../alerts.ts';
import { ottisRunning } from '../state.ts';
import { bodyHash, hasSecrets, isEnglish, leakOf, relayHash, sha256, textHash } from './content.ts';
import { carlosActiveInSession, carlosChats, eventIdentity, nextLocal, ottisIdentity, primaryWaId, sessionOnline } from './facts.ts';
import type { Identity, SendChat, SendDirectory, SendSession } from './facts.ts';
import { isCarlosChat, recipientGuard, sendChatOf } from './guard.ts';
import type { GuardTarget } from './guard.ts';
import { eventChat, isExcludedChat, isOwnChat, isSeenIn, resolveChat, seenChatId } from './ids.ts';
import type { ChatResolution, ResolvedChat } from './ids.ts';
import { checkRecipient, findMe, limitKeyOf, overHourly } from './limits.ts';
import type { Me } from './limits.ts';
import { checkAtOf, failureOf, overallOf, settleEntry } from './outcome.ts';
import type { Notice, SendEntry } from './outcome.ts';
import { APPROVALS, questionTargetOf, releaseQuestionTarget, useQuestionTarget } from './questions.ts';
import { shadowBarred } from './shadow.ts';
import { postTalk } from './talk.ts';
// Media relayed to a session is saved first; a session's file post is read back to send it.
import { forgetUpload, keepDraft, MEDIA_DIR, readMedia, saveDownload } from '../session/media.ts';
import type { SavedMedia } from '../session/media.ts';
import { senderLabel } from '../session/sender.ts';
import { sessionTextKeys } from '../session/hidden.ts';

export const INBOX: string = list.tools.inbox;
/** An unread inbox item lives 14 days (§6.3). */
const INBOX_UNREAD_MS = 14 * DAY_MS;
/** Characters of the text a confirmation quotes (§5.5). */
const CONFIRM_CHARS = 80;
/** The statuses an action may be decided again from. */
export const WAITING_STATUSES: readonly string[] = ['held', 'asked', 'awaiting-approval'];

// --- What ask and release use ----------------------------------------------------------------------

/** The action the owner would be asked about: exactly what would go out, and to whom. */
export interface ProposedAction {
  tool: 'send_message' | 'relay';
    /** The model's input, as validated: deciding again runs the same steps on it. */
  input: Record<string, unknown>;
    /** The recipient: chat:..., ref:... or session:..., and its name for the owner. */
  to: { kind: 'chat' | 'session'; id: string; name: string };
    /** send_message: the text as the model wrote it; relay: the stored original, verbatim. */
  text: string;
  replyToId?: string;
  urgent?: boolean;
    /** relay: the chat the message is in, and its kind; a media original's label for the owner. */
  from?: { chatId: string; name: string; messageId: string; kind: 'text' | 'media'; media?: string };
}

/** The message that woke Ottis, as the event's view shows it (names and local time, never ids). */
export interface TriggerMessage {
  chat: string | null;
  sender: string | null;
  time: string;
  text: string | null;
}

/** The trigger of an ask: the event's view (names and the local time, never ids). */
export function triggerOf(view: KnownEvent['doc']['view']): TriggerMessage | null {
  return view ? { chat: view.chat?.name ?? null, sender: view.sender?.name ?? null, time: view.time_local, text: view.message?.text ?? null } : null;
}

export interface AskRequest {
  event: KnownEvent;
    /** The action (its claim key): the question or approval is named by it. */
  claim: ClaimKey;
    /** The actor the engine asked for: the owner (a panel approval, §5.4) or anyone else (a question). */
  actor: Actor;
  actorIsCarlos: boolean;
  ruleId: string;
  reason: string;
  proposed: ProposedAction;
  trigger: TriggerMessage | null;
    /** The policy the action was decided on. */
  policy: LoadedPolicy;
  now: Date;
}

export type AskOutcome =
  | { status: 'asked_carlos'; questionId: string }
  | { status: 'awaiting_approval'; approvalId: string }
  | { status: 'unavailable' }
    /** A session's post that would ask the owner once more than the session's question limits allow: nothing was done. */
  | { status: 'rate-limited' };

/** What a session's post over its question limits is refused with (tools/session/routes.ts). */
export const ASK_LIMIT_MESSAGE = 'This needs Carlos’s OK, and this session asked him as often as it may for now; nothing was done.';

/**
 * The hook for an `ask` verdict. It resolves `unavailable` only when it did nothing at all; once it may have
 * done anything it resolves asked_carlos or awaiting_approval, or throws (a throw propagates: the call may
 * have acted). `rate-limited`: a session's post over its limits (nothing done either).
 */
export type AskHook = (req: AskRequest) => Promise<AskOutcome>;

/** Without a hook: an ask does nothing and the model is told so. */
export const ASK_NOT_BUILT: AskHook = async () => ({ status: 'unavailable' });

export interface SendDeps {
  db: () => Db;
  openwa: OpenWa;
    /** OTTIS_OPENWA_MODE: in shadow new work is stamped (shadow.ts); in any other, work stamped in shadow never goes out. */
  mode: OpenWaMode;
  raise: RaiseAlert;
  onAsk?: AskHook;
    /** The clock for sentAt and check times (tests). */
  now?: () => Date;
    /** The media store's directory (MEDIA_DIR unless given: tests). */
  mediaDir?: string;
}

// --- The call's state ------------------------------------------------------------------------------

/** A refusal before anything went out: the action is marked refused, the model gets the result. */
class Refusal extends Error {
  readonly result: ToolResult;
  constructor(result: ToolResult) {
    super('refused');
    this.result = result;
  }
}
function refuse(code: ToolErrorCode, message?: string, use?: ToolName): never {
  throw new Refusal(toolError(code, message, use));
}
function resolved(r: ChatResolution): ResolvedChat {
  if (!r.ok) throw new Refusal(r.result);
  return r.target;
}

/** The identity an action acts as, kept on a held or asked action (never shown to the owner). */
interface ActingAs {
  identity: Identity;
  replyToAddressed?: boolean;
}

interface Env {
  event: KnownEvent;
  key: ClaimKey;
  input: Record<string, unknown>;
    /** The decision's time: the call's, or the redecision's. */
  at: Date;
  db: Db;
  openwa: OpenWa;
  onAsk: AskHook;
  clock: () => Date;
  dir: SendDirectory;
  ruleset: LoadedPolicy['ruleset'];
  policy: LoadedPolicy;
  carlosEvent: boolean;
  audit: HandlerAudit;
    /** Writes fields to the action: updateClaim during a call, the action by _id for redecide. */
  record: (fields: Record<string, unknown>) => Promise<void>;
    /** redecide: who acts now. Null: per §4.3, from the event. */
  as: ActingAs | null;
    /** True from the first moment something may have gone out. */
  acted: boolean;
    /** The question whose target let this through: used up only once the action is allowed or asked. */
  question: string | null;
  me: Me | null;
  facts: { running: boolean; active: boolean };
  sends: SendEntry[];
  notices: Notice[];
    /** redecide of a relay: the original as it was proposed must read the same. */
  expect?: { text: string; kind: 'text' | 'media' };
    /** The media store's directory. */
  mediaDir: string;
}

/** The stored original a relay carries. */
interface Source {
  chat: ResolvedChat;
    /** chat:... or the ref, as the model named it. */
  chatId: string;
  name: string;
  message: WaMessage;
}

interface PlanBase {
  tool: 'send_message' | 'relay';
    /** chat:..., ref:... or session:..., as the model named it. */
  targetId: string;
    /** What duplicates and rates count by (limits.ts). */
  limitKey: string;
  targetName: string;
    /** send_message: the model's text; relay: the original's body (or caption); a session's file: its label. */
  text: string;
  hash: string;
  kind: 'text' | 'media' | 'file';
  urgent: boolean;
  secrets: boolean;
  identity: Identity;
  actor: Actor;
  replyToAddressed?: boolean;
}
interface ChatPlan extends PlanBase {
  to: 'chat';
  chat: ResolvedChat;
    /** The directory's own view of the chat, null outside the directory. */
  sendChat: SendChat | null;
  quoteKey?: string;
  source?: Source;
    /** A session's file post (its upload in the media store). */
  file?: PlanFile;
}
/** A session's upload, as a send carries it: read back from the store only to send it. */
interface PlanFile {
  mediaId: string;
  name: string;
  mime: string;
}
interface SessionPlan extends PlanBase {
  to: 'session';
  session: SendSession;
  source: Source;
}
type Plan = ChatPlan | SessionPlan;

interface Obligations {
  kinds: Set<string>;
  until: string | null;
}

const SLUG = /^[a-z]+(-[a-z]+)*$/;
/** A rule's reason is shown only when it is plain words and ids. */
const PLAIN_REASON = /^[a-z0-9][a-z0-9:. -]{0,99}$/i;
const plainReason = (reason: string): string | null => (PLAIN_REASON.test(reason) && !holdsPhone(reason) ? reason : null);

const chatLabel = (t: ResolvedChat): string => safeName(t.chat?.name) ?? UNKNOWN_CHAT;
const sessionLabel = (s: SendSession): string => safeName(s.name) ?? 'a session';

/** The session whose post this is (its event is a session-request), or null: whoever decides it, it is signed and confirmed as the session's. */
function postingSession(env: Pick<Env, 'event' | 'dir'>): SendSession | null {
  if (env.event.doc.kind !== 'session-request') return null;
  const s = env.dir.session(env.event.actor.id);
  return s && s.kind !== 'ottis' ? s : null;
}
const first = (s: string, n: number): string => {
  const cps = Array.from(s);
  return cps.length > n ? `${cps.slice(0, n).join('')}…` : s;
};

function obligationsOf(list: unknown[]): Obligations {
  const kinds = new Set<string>();
  let until: string | null = null;
  for (const o of list) {
    const r = o !== null && typeof o === 'object' ? (o as { kind?: unknown; until?: unknown }) : {};
    kinds.add(typeof r.kind === 'string' ? r.kind : '?');
    if (r.kind === 'hold' && typeof r.until === 'string') until = r.until;
  }
  return { kinds, until };
}

/** Every attempt the action holds, its own and its notices': what the unknown-outcome check reads. */
const entriesOf = (env: Pick<Env, 'sends' | 'notices'>): SendEntry[] => [...env.sends, ...env.notices.flatMap((n) => n.sends ?? [])];

/** Who acts (§4.3): the identity redecide was given; Ottis's own session for a reply in the event's own chat to someone other than the owner; else the event's actor. */
function actingAs(env: Env, target: ResolvedChat | null): ActingAs & { actor: Actor } {
  if (env.as) return { ...env.as, actor: resolveActor(env.as.identity, env.dir) as Actor };
  if (target && isOwnChat(env.event, target) && !env.carlosEvent) return { identity: ottisIdentity(env.dir), actor: ottisActor(env.dir), replyToAddressed: env.event.doc.addressed === true };
  return { identity: eventIdentity(env.event, env.dir), actor: env.event.actor };
}

/** What a held or asked action keeps of its acting identity. */
const actingOf = (plan: Plan): ActingAs => ({ identity: plan.identity, ...(plan.replyToAddressed !== undefined ? { replyToAddressed: plan.replyToAddressed } : {}) });

// --- send_message ----------------------------------------------------------------------------------

interface SendInput {
  chat_id: string;
  text?: string;
  reply_to_id?: string;
  urgent?: boolean;
    /** A session's file post, its upload in the media store (never the model's: only a session-request event may carry one). */
  file?: { media_id: string; name: string };
}

async function sendMessage(env: Env): Promise<HandlerOutcome> {
  const input = env.input as unknown as SendInput; // validated by its schema in tools/call.ts (or by its route)
    // A session's post may carry a file; nothing else may.
  const bySession = env.event.doc.kind === 'session-request';
  if (input.file !== undefined && !bySession) refuse('invalid-input', 'send_message sends text only; nothing was done.');
  if (input.file === undefined && (typeof input.text !== 'string' || input.text.trim() === '')) refuse('invalid-input', 'The text is empty; write the message and call again once.');
  if (input.chat_id === 'panel') {
    if (env.as) refuse('recipient-not-allowed', 'panel is only for the talk page; nothing was done.');
    return panelPost(env, input as SendInput & { text: string });
  }
  const target = resolved(resolveChat(input.chat_id, env.event, env.dir));
  env.audit.targetChatId = seenChatId(target);
    // A session reaches the owner with ask-carlos, never with a post that could pass for Ottis's own words.
  if (bySession && (target.chat === null || isCarlosChat(sendChatOf(env.dir, target)))) refuse('recipient-not-allowed', 'A session reaches Carlos with ask-carlos, not with a post; nothing was done.');
    // No recipient guard for a session: an excluded person's chat is refused here.
  if (bySession && isExcludedChat(env.dir, target)) refuse('not-allowed', 'Not allowed: excluded-person.');
  if (input.reply_to_id !== undefined && !isSeenIn(env.event, target, input.reply_to_id)) refuse('unknown-message');
  if (!env.as) await guard(env, 'send_message', { kind: 'chat', chat: target });
  const acting = actingAs(env, target);
  env.audit.actor = auditActor(acting.actor);
  const file = input.file !== undefined ? await uploadOf(env, input.file) : null;
    // A file goes by its label ("[file] <name>"): what the owner is shown and what the checks and a confirmation read.
  const text = file ? `[file] ${file.name}` : (input.text as string);
  const plan: ChatPlan = {
    to: 'chat',
    tool: 'send_message',
    targetId: seenChatId(target),
    limitKey: limitKeyOf(target),
    targetName: chatLabel(target),
    chat: target,
    sendChat: sendChatOf(env.dir, target),
    text,
    hash: file ? textHash(`file\n${file.sha256}`) : textHash(text),
    kind: file ? 'file' : 'text',
    urgent: env.carlosEvent && input.urgent === true, // honoured only under the owner's own events
    secrets: hasSecrets(text),
    ...(file ? { file: { mediaId: file.mediaId, name: file.name, mime: file.mime } } : {}),
    ...(input.reply_to_id !== undefined ? { quoteKey: input.reply_to_id } : {}),
    identity: acting.identity,
    actor: acting.actor,
    ...(acting.replyToAddressed !== undefined ? { replyToAddressed: acting.replyToAddressed } : {}),
  };
  noLeak(env, plan);
  return decideAndAct(env, plan);
}

/** A session's upload for this very post, as the store recorded it, or a refusal; its bytes are read only when sent. */
async function uploadOf(env: Env, f: { media_id: string; name: string }): Promise<PlanFile & { sha256: string }> {
  const got = await readMedia({ db: env.db, dir: env.mediaDir }, f.media_id, { kind: 'upload', eventId: env.event.id });
  if (!got || got.doc.name !== f.name) refuse('unavailable', 'The file is no longer here; nothing was done.');
  return { mediaId: got.doc._id, name: f.name, mime: got.doc.mime, sha256: got.doc.sha256 };
}

/** `panel`: only under a talk-page event; a talk line, no engine request. */
async function panelPost(env: Env, input: SendInput & { text: string }): Promise<HandlerOutcome> {
  if (env.event.doc.kind !== 'carlos-session' || env.event.actor.trust !== 'carlos-session')
    refuse('recipient-not-allowed', 'panel is only for events from the talk page; answer the chat the event came from.');
  if (input.reply_to_id !== undefined) refuse('unknown-message', 'There is no message to quote in the talk thread.');
  env.audit.targetChatId = 'panel';
  env.audit.actor = auditActor(env.event.actor);
  const hash = textHash(input.text);
  await env.record({ status: 'checking', chatId: 'panel', channel: 'panel', text: input.text, textHash: hash, limitAt: env.at });
  await limits(env, 'panel', hash);
  env.acted = true;
  const at = env.clock();
  await postTalk(env.db, { eventId: env.event.id, kind: 'reply', text: input.text, at });
  await env.record({ status: 'posted', postedAt: at });
  return { result: toolOk({ status: 'sent_to_panel' }), audit: env.audit };
}

// --- relay -----------------------------------------------------------------------------------------

interface RelayInput {
  from_chat: string;
  message_id: string;
  to: string;
}

async function relay(env: Env): Promise<HandlerOutcome> {
  const input = env.input as unknown as RelayInput; // validated by its schema in tools/call.ts
  const from = resolved(resolveChat(input.from_chat, env.event, env.dir));
  if (!isSeenIn(env.event, from, input.message_id)) refuse('unknown-message');
    // Ottis's message with a session's words is never relayed, before anything is asked.
  let sessionText: boolean;
  try {
    sessionText = (await sessionTextKeys(env.db, [input.message_id])).has(input.message_id);
  } catch {
    refuse('unavailable', 'It could not be checked now; nothing was done.');
  }
  if (sessionText) refuse('not-allowed', "Not allowed: a session's message can't be relayed. Nothing was done.");

  let target: GuardTarget;
  if (input.to.startsWith('session:')) {
    const session = env.dir.session(input.to);
    if (!session) refuse('unknown-chat', 'There is no session with that id.');
    if (session.kind === 'ottis') refuse('recipient-not-allowed', 'A message is never relayed to Ottis itself.', 'ask_carlos');
    target = { kind: 'session', session };
    env.audit.targetChatId = session._id;
  } else {
    const to = resolved(resolveChat(input.to, env.event, env.dir));
    env.audit.targetChatId = seenChatId(to);
        // Relay sanity: never back into the chat the message is in.
    if (to.waId === from.waId || (to.chat !== null && to.chat._id === from.chat?._id)) refuse('recipient-not-allowed', 'A message is never relayed to the chat it is in.');
    target = { kind: 'chat', chat: to };
  }
  if (!env.as) await guard(env, 'relay', target, from);

    // The stored original: a relay never carries the model's text.
  const original = await readOriginal(env, from, input.message_id);
    // A backstop: an excluded person's messages, and messages of nobody known, never reach the model.
  if (!original.fromMe && original.sender === null) refuse('not-allowed', 'Not allowed: unknown-sender.');
  if (!original.fromMe && isExcludedSender(env.dir, original.sender)) refuse('not-allowed', 'Not allowed: excluded-person.');
  const kind = original.hasMedia ? 'media' : 'text';
    // Decided again: what the owner was shown is what goes, or nothing.
  if (env.expect && (sha256(original.body) !== sha256(env.expect.text) || kind !== env.expect.kind)) refuse('not-allowed', 'Not allowed: the message changed since it was proposed.');

  const { identity, actor } = actingAs(env, null);
  env.audit.actor = auditActor(actor);
  const source: Source = { chat: from, chatId: seenChatId(from), name: chatLabel(from), message: original };
  const base = {
    tool: 'relay' as const,
    text: original.body,
    hash: relayHash(limitKeyOf(from), original.key),
    kind,
    urgent: false,
        // A media item's content cannot be read: only its caption is checked.
    secrets: hasSecrets(original.body),
    identity,
    actor,
    source,
  } satisfies Partial<PlanBase> & { source: Source };
  if (target.kind === 'session') {
        // Media is saved to the store when delivered, never before it is allowed.
    const s = target.session;
    return decideAndAct(env, { ...base, to: 'session', targetId: s._id, limitKey: s._id, targetName: sessionLabel(s), session: s });
  }
  const to = target.chat;
  const plan: ChatPlan = { ...base, to: 'chat', targetId: seenChatId(to), limitKey: limitKeyOf(to), targetName: chatLabel(to), chat: to, sendChat: sendChatOf(env.dir, to) };
    // No-leak cannot read a picture or a file: only text goes to such a chat.
  if (kind === 'media' && plan.sendChat?.noLeak) refuse('no-leak', 'Media cannot be checked for this chat; ask Carlos instead.', 'ask_carlos');
  noLeak(env, plan);
  return decideAndAct(env, plan);
}

async function readOriginal(env: Env, from: ResolvedChat, key: string): Promise<WaMessage> {
  let original: WaMessage | undefined;
  try {
    original = (await env.openwa.messages(from.waId, { limit: HISTORY_WINDOW })).find((m) => m.key === key);
  } catch (err) {
    if (err instanceof OpenWaError && err.code === 'unknown-chat') refuse('unknown-chat');
    refuse('unavailable', 'WhatsApp could not be read to find the message; nothing was done.');
  }
  return original ?? refuse('unknown-message', 'That message is no longer within reach; nothing was done.');
}

// --- Shared steps ----------------------------------------------------------------------------------

/** §5.3. A question's target is noted here and used up only once the action is allowed or asked. */
async function guard(env: Env, tool: 'send_message' | 'relay', target: GuardTarget, fromChat?: ResolvedChat): Promise<void> {
  const q = env.carlosEvent && target.kind === 'chat' ? await questionTargetOf(env.db, env.event) : null;
  const g = recipientGuard({ tool, event: env.event, dir: env.dir, carlosEvent: env.carlosEvent, target, ...(fromChat ? { fromChat } : {}), questionTarget: q?.chatId ?? null, now: env.at.toISOString() });
  if (!g.ok) throw new Refusal(g.result);
  if (g.via === 'question' && q) env.question = q.questionId;
}

async function useQuestion(env: Env): Promise<void> {
  if (env.question !== null && !(await useQuestionTarget(env.db, env.question, env.key, env.at)))
    refuse('recipient-not-allowed', 'That recipient is not allowed under this event; ask Carlos first.', 'ask_carlos');
}

/** No-leak (§5.6), for a chat marked noLeak: no phone number, email, or another chat's or person's name. */
function noLeak(env: Env, plan: ChatPlan): void {
  const chat = plan.sendChat;
  if (!chat?.noLeak) return;
  const own = chat.personId ? env.dir.person(chat.personId) : null;
  const all = [...env.dir.chats.map((c) => c.name), ...env.dir.persons.map((p) => p.name ?? '')];
  const allowed = [chat.name, own?.name ?? '', ...env.dir.persons.filter((p) => p.waIds.some((w) => chat.waIds.includes(w))).map((p) => p.name ?? ''), env.dir.carlos?.name ?? '', 'Ottis'];
  if (leakOf(plan.text, { all, allowed })) refuse('no-leak', 'This chat must not get phone numbers, emails or other people’s names; ask Carlos instead.', 'ask_carlos');
}

/** Duplicates and the per-recipient rate, once the action holds its limit fields. */
async function limits(env: Env, limitKey: string, hash: string): Promise<void> {
  env.me = await findMe(env.db, env.key);
  const why = await checkRecipient(env.db, env.me, { chatId: limitKey, textHash: hash }, env.at);
  if (why === 'duplicate') refuse('duplicate', 'The same message already went to this recipient in the last 30 minutes; do not send it again.');
  if (why === 'rate-limited') refuse('rate-limited', 'Too many messages to this recipient for now; nothing was sent.');
}

const UNKNOWN_RESULT: ToolResult = toolOk({ status: 'unknown', message: 'It may have gone through; do not send it again.' });

/** §5.2 steps 6 (the rest) to 8: the record, limits, facts, the engine, and the verdict. */
async function decideAndAct(env: Env, plan: Plan): Promise<HandlerOutcome> {
  await env.record({
    status: 'checking',
    chatId: plan.limitKey,
    ...(plan.targetId !== plan.limitKey ? { ref: plan.targetId } : {}),
    channel: plan.to === 'session' ? 'inbox' : 'whatsapp',
    text: plan.text,
    textHash: plan.hash,
    limitAt: env.at,
    ...(plan.source ? { source: { chatId: plan.source.chatId, key: plan.source.message.key } } : {}),
  });
  await limits(env, plan.limitKey, plan.hash);

  const nowIso = env.at.toISOString();
  const running = await ottisRunning(() => env.db);
    // The Stop switch holds everything (§7).
  if (plan.to === 'session' && !running) return held(env, plan, { until: null, ruleId: null, reason: 'ottis-down' });
  const active = await carlosActiveInSession(env.db, env.at);
  env.facts = { running, active };
  let request: Record<string, unknown>;
  if (plan.to === 'session') {
    const online = await sessionOnline(env.db, plan.session._id, env.at);
    const src = plan.source.chat;
    request = relayRequest({ identity: plan.identity, chat: src.chat?._id ?? src.waId, session: plan.session._id, online, content: { hasSecrets: plan.secrets, kind: plan.kind } }, env.dir, nowIso);
  } else {
    request = sendRequest(
      {
        identity: plan.identity,
                // A chat outside the directory goes by its WhatsApp id, so its person's flags still apply.
        chat: plan.chat.chat?._id ?? plan.chat.waId,
        ottisRunning: running,
        content: { hasSecrets: plan.secrets, kind: plan.kind, urgent: plan.urgent },
        carlosActiveInSession: active,
        ...(plan.replyToAddressed !== undefined ? { replyToAddressed: plan.replyToAddressed } : {}),
      },
      env.dir,
      nowIso,
    );
  }
  const decision = decide(request, env.ruleset);
  const obl = obligationsOf(decision.obligations);
  env.audit.verdict = decision.verdict;
  env.audit.ruleId = decision.ruleId;
  env.audit.obligations = [...obl.kinds].filter((k) => SLUG.test(k)).slice(0, 10);

  if (decision.verdict === 'allow') return plan.to === 'session' ? deliverInbox(env, plan, decision.ruleId, obl, request) : allow(env, plan, decision.ruleId, obl, request);
  if (decision.verdict === 'ask') return ask(env, plan, decision.ruleId, decision.reason, obl);
  return deny(env, plan, decision.ruleId, decision.reason, obl);
}

/** Obligations this tool can meet, per verdict and recipient; anything else refuses the action (fail closed). */
const KNOWN = {
  allowChat: new Set(['verbatim', 'both-carlos-numbers', 'english', 'confirm-to-carlos', 'notify-carlos']),
  allowSession: new Set(['verbatim', 'sign-relay', 'notify-carlos']),
  deny: new Set(['hold', 'notify-carlos', 'tell-in-session']),
  ask: new Set<string>(),
};
function onlyKnown(obl: Obligations, known: Set<string>): void {
  for (const k of obl.kinds) if (!known.has(k)) refuse('unavailable', 'The rules ask for something this tool cannot do; nothing was done.');
}

function proposedOf(env: Env, plan: Plan): ProposedAction {
  return {
    tool: plan.tool,
    input: env.input,
    to: { kind: plan.to, id: plan.targetId, name: plan.targetName },
    text: plan.text,
    ...(plan.to === 'chat' && plan.quoteKey ? { replyToId: plan.quoteKey } : {}),
    ...(plan.tool === 'send_message' ? { urgent: plan.urgent } : {}),
    ...(plan.source
      ? { from: { chatId: plan.source.chatId, name: plan.source.name, messageId: plan.source.message.key, kind: plan.kind === 'media' ? ('media' as const) : ('text' as const), ...(plan.kind === 'media' ? { media: mediaLabel(plan.source.message) } : {}) } }
      : {}),
  };
}

/** What a media original is, for the owner: "[photo]", or "[file]" and its file name when fit to show. */
function mediaLabel(m: WaMessage): string {
  const photo = m.type === 'image' || (m.mime ?? '').startsWith('image/');
  if (photo) return '[photo]';
  const name = safeName(m.filename);
  return name ? `[file] ${name}` : '[file]';
}

/** The decision's route (context.route), if any. */
function routeOf(env: Pick<Env, 'dir'>, request: Record<string, unknown>) {
  const id = (request.context as { route?: { id?: unknown } } | undefined)?.route?.id;
  return typeof id === 'string' ? env.dir.route(id) : null;
}

/** The signature `verbatim` adds (§5.5): the route's, when the send goes over one; else the chat's. */
function signatureOf(env: Pick<Env, 'dir'>, chat: SendChat | null, request: Record<string, unknown>): string | null {
  const sig = routeOf(env, request)?.signature?.trim();
  if (sig) return sig;
  if (chat?.signature === 'ottis') return '— Ottis';
  if (chat?.signature === 'carlos-via-ottis') return '— Carlos, via Ottis';
  return null;
}

/** A session's post is signed as the session's, never with a chat's signature (it must not read as the owner's or Ottis's words). */
function sessionSignature(env: Pick<Env, 'dir' | 'at'>, plan: ChatPlan, session: SendSession): string {
  const route = plan.chat.chat ? env.dir.activeRoute(plan.chat.chat._id, session._id, env.at.toISOString()) : null;
  return route?.signature?.trim() || `— ${sessionLabel(session)}, via Ottis`;
}

interface Target {
  chatId: string;
  waId: string;
}
type Payload =
  | { op: 'text'; body: string; quote?: { chatId: string; key: string } }
  | { op: 'forward'; body: string; fromWaId: string; key: string }
    /** A session's file; `body` is its caption. */
  | { op: 'file'; body: string; file: { bytes: Uint8Array; mime: string; name: string } };

/**
 * The one send loop: each attempt is on record before its first byte goes out, one failure never stops the
 * next, nothing is retried.
 */
async function sendEach(env: Pick<Env, 'openwa' | 'clock' | 'acted'>, targets: readonly Target[], payload: Payload, keep: (sends: SendEntry[], done: boolean) => Promise<void>): Promise<SendEntry[]> {
  const at = env.clock();
  const hash = bodyHash(payload.body);
    // A file's entry also keeps its type and name, which the unknown-outcome check matches on.
  const fileOf = payload.op === 'file' ? { mime: payload.file.mime, name: payload.file.name } : {};
  const sends: SendEntry[] = targets.map((t) => ({ chatId: t.chatId, op: payload.op, bodyHash: hash, at, status: 'sending', ...fileOf }));
  await keep(sends, false);
  env.acted = true;
  for (const [i, t] of targets.entries()) {
    let r: SendResult;
    try {
      r =
        payload.op === 'forward'
          ? await env.openwa.forward({ from: payload.fromWaId, to: t.waId, key: payload.key })
          : payload.op === 'file'
            ? await env.openwa.sendFile(t.waId, { bytes: payload.file.bytes, mime: payload.file.mime }, { name: payload.file.name, ...(payload.body ? { caption: payload.body } : {}) })
            : await env.openwa.sendText(t.waId, payload.body, payload.quote?.chatId === t.chatId ? { quoteKey: payload.quote.key } : {});
    } catch {
      r = { status: 'unknown' }; // the adapter threw mid-send: it may have gone out
    }
    sends[i] = settleEntry(sends[i] as SendEntry, r);
  }
  await keep(sends, true);
  return sends;
}

async function allow(env: Env, plan: ChatPlan, ruleId: string, obl: Obligations, request: Record<string, unknown>): Promise<HandlerOutcome> {
  onlyKnown(obl, KNOWN.allowChat);
    // A relay forwards the stored original; send_message sends the model's text.
  const source = plan.source;
  const forward = source !== undefined;
  if (obl.kinds.has('english') && !isEnglish(plan.text)) {
    refuse('not-english', forward ? 'The rules ask for English here, and that message is not in English; nothing was done.' : 'This message must be in English; write it in English and call again.');
  }
    // A forward is verbatim by nature; a text gets the signature; a session's post always the session's.
  const poster = postingSession(env);
  if (env.event.doc.kind === 'session-request' && !poster) refuse('unavailable', 'The session that posted this is no longer in the directory; nothing was done.');
  const signature = poster ? sessionSignature(env, plan, poster) : !forward && obl.kinds.has('verbatim') ? signatureOf(env, plan.sendChat, request) : null;
  const body = signature ? `${plan.text}\n\n${signature}` : plan.text;
  if (body.length > MAX_TEXT) refuse('invalid-input', 'The text is too long once signed; shorten it and call again once.');
    // A session's file goes as itself; its bytes are read back here, checked against the store's record, and only here.
  let upload: { bytes: Uint8Array; mime: string; name: string } | null = null;
  if (plan.file) {
    if (forward || plan.quoteKey) refuse('invalid-input', 'A file is sent on its own; nothing was done.');
    const got = await readMedia({ db: env.db, dir: env.mediaDir }, plan.file.mediaId, { kind: 'upload', eventId: env.event.id });
    if (!got || got.doc.mime !== plan.file.mime) refuse('unavailable', 'The file is no longer here; nothing was done.');
    upload = { bytes: got.bytes, mime: plan.file.mime, name: plan.file.name };
  }

    // both-carlos-numbers: every chat with mode carlos, only ever for one of the owner's own chats.
  let targets: Target[] = [{ chatId: plan.targetId, waId: plan.chat.waId }];
  if (obl.kinds.has('both-carlos-numbers')) {
    if (!isCarlosChat(plan.sendChat)) refuse('unavailable', 'The rules ask to reach both of Carlos’s numbers, and this is not his chat; nothing was done.');
    targets = carlosChats(env.dir)
      .map((c) => ({ chatId: c._id, waId: c._id === plan.targetId ? plan.chat.waId : primaryWaId(c) }))
      .filter((t): t is Target => t.waId !== null);
  }
    // The hourly cap counts messages: both numbers are two.
  await env.record({ messageCount: targets.length });
  if (await overHourly(env.db, env.me as Me, targets.length, env.at)) refuse('rate-limited', 'Too many messages in the last hour; nothing was sent.');
  await useQuestion(env);

  const payload: Payload = source
    ? { op: 'forward', body: plan.text, fromWaId: source.chat.waId, key: source.message.key }
    : upload
      ? { op: 'file', body: signature ?? '', file: upload }
      : { op: 'text', body, ...(plan.quoteKey ? { quote: { chatId: plan.targetId, key: plan.quoteKey } } : {}) };
  const sends = await sendEach(env, targets, payload, async (s, done) => {
    env.sends = s;
    if (!done) return env.record({ status: 'sending', sends: s, ruleId, checkAt: checkAtOf(entriesOf(env), env.clock()) });
    const o = overallOf(s);
    return env.record({ status: o.status, sends: s, ...(o.keys.length ? { sentKeys: o.keys, sentAt: env.clock() } : {}), checkAt: checkAtOf(entriesOf(env), env.clock()), ...(o.code ? { code: o.code } : {}) });
  });
  const o = overallOf(sends);
  env.audit.messageIds = o.keys.slice(0, 4);
  if (o.status === 'drafted') env.audit.drafted = true;
    // A send is never tried again, so a session's file is not needed once it was tried; a draft's is kept for review,
    // up to the drafts' byte cap (noted on the row when it was not).
  if (plan.file && o.status === 'drafted') {
    if (!(await keepDraft({ db: env.db, dir: env.mediaDir }, plan.file.mediaId, env.clock()))) await env.record({ draftFileKept: false });
  } else if (plan.file) await forgetUpload({ db: env.db, dir: env.mediaDir }, plan.file.mediaId, env.clock());

    // A draft (shadow mode) goes on as a send would, its notices drafted too; the receipt is the one a send gets.
  if (o.status === 'sent' || o.status === 'drafted') {
    if (obl.kinds.has('confirm-to-carlos')) await confirmToCarlos(env, plan, poster);
    const route = routeOf(env, request);
    if (obl.kinds.has('notify-carlos') || route?.notifyCarlos === true) {
      const by = poster ?? (plan.actor.kind === 'session' && plan.actor.id ? env.dir.session(plan.actor.id) : null);
      await noticeToCarlos(env, 'notify', by ? 'Sent a message to {chat} for {session}.' : 'Sent a message to {chat}.', { chat: plan.targetName, session: by ? sessionLabel(by) : '' });
    }
    return { result: toolOk({ status: 'sent', message_ids: o.keys }), audit: env.audit };
  }
  if (o.status === 'unknown') return { result: UNKNOWN_RESULT, audit: env.audit };
  const f = failureOf(o.code ?? 'unavailable');
  return { result: toolError(f.code, f.message), audit: env.audit };
}

/** A relay to a session: an inbox item with the original verbatim, named per §6.3 (never a WhatsApp id). */
async function deliverInbox(env: Env, plan: SessionPlan, ruleId: string, obl: Obligations, request: Record<string, unknown>): Promise<HandlerOutcome> {
  onlyKnown(obl, KNOWN.allowSession);
    // sign-relay: the item says it is the owner's, so only ever for the owner's own relay.
  const trust = plan.actor.trust;
  if (obl.kinds.has('sign-relay') && trust !== 'carlos-whatsapp' && trust !== 'carlos-session') refuse('unavailable', 'The rules ask to sign this relay as Carlos’s, and he did not send it; nothing was done.');
    // A media original is saved to the store first (once per message); the session fetches it by id. Never opened here.
  let media: SavedMedia | null = null;
  if (plan.kind === 'media') {
    try {
      const src = plan.source;
      media = await saveDownload({ db: env.db, dir: env.mediaDir }, env.openwa, { chatId: limitKeyOf(src.chat), waId: src.chat.waId, key: src.message.key, name: src.message.type === 'image' ? null : safeName(src.message.filename), now: env.clock() });
    } catch {
      refuse('unavailable', 'The media could not be saved; nothing was relayed.');
    }
  }
  await useQuestion(env);
  const route = routeOf(env, request);
  const m = plan.source.message;
  const at = env.clock();
  const from = obl.kinds.has('sign-relay') ? { kind: trust } : route ? { kind: 'route', routeId: route._id } : { kind: 'ottis' };
    // Named by the action, so a crash between the insert and the record leaves no second item.
  const inboxId = `inbox:${sha256(`${env.key.eventId}\n${env.key.toolUseId}`).slice(0, 32)}`;
  const item = {
    _id: inboxId,
    sessionId: plan.session._id,
    kind: 'relay',
    at,
    readAt: null,
    expiresAt: new Date(at.getTime() + INBOX_UNREAD_MS),
    eventId: env.event.id,
    toolUseId: env.key.toolUseId,
    from,
    chat: { id: plan.source.chat.chat?._id ?? null, name: plan.source.name },
    sender: { name: senderLabel(env.dir, m) },
    time: m.timestamp ? localTime(new Date(m.timestamp * 1000), timeZoneOf(env.dir)) : null,
    text: m.body,
    ...(media ? { media: { id: media.id, mime: media.mime, size: media.size, name: media.name } } : {}),
  };
  env.acted = true;
  try {
    await env.db.collection<{ _id: string }>(INBOX).insertOne(item);
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err; // already there: this action put it there
  }
  await env.record({ status: 'delivered', inboxId, deliveredAt: at, ruleId });
  if (obl.kinds.has('notify-carlos') || route?.notifyCarlos === true) {
    await noticeToCarlos(env, 'notify', 'Relayed a message from {chat} to {session}.', { chat: plan.source.name, session: plan.targetName });
  }
  return { result: toolOk({ status: 'sent' }), audit: env.audit };
}

/** Stores a held action with what deciding it again needs. */
async function held(env: Env, plan: Plan, why: { until: Date | null; ruleId: string | null; reason: string | null }): Promise<HandlerOutcome> {
  if (why.ruleId === null) {
    env.audit.verdict = 'deny';
    env.audit.obligations = ['hold'];
  }
    // A hold is accepted: it uses up a question's target, as an allow or an ask does.
  await useQuestion(env);
  await env.record({ status: 'held', heldUntil: why.until, ruleId: why.ruleId, reason: why.reason, proposed: proposedOf(env, plan), actingAs: actingOf(plan) });
  return { result: toolOk({ status: 'held', until: why.until ? why.until.toISOString() : null }), audit: env.audit };
}

async function deny(env: Env, plan: Plan, ruleId: string, reason: string, obl: Obligations): Promise<HandlerOutcome> {
  onlyKnown(obl, KNOWN.deny);
  const why = plainReason(reason);
  if (obl.kinds.has('hold')) {
    const until = obl.until ? nextLocal(env.at, obl.until, env.dir) : null;
    if (obl.until && !until) refuse('unavailable', 'The rules hold this until a time this tool cannot read; nothing was done.');
    const out = await held(env, plan, { until, ruleId, reason: why });
    if (obl.kinds.has('notify-carlos')) {
      if (plan.to === 'session') await noticeToCarlos(env, 'notify', 'A message for {session} is held: the session is offline. It goes when the session reads its inbox.', { session: plan.targetName });
      else await noticeToCarlos(env, 'notify', 'A message to {chat} is held; it goes when the rules allow it.', { chat: plan.targetName });
    }
    return out;
  }
  if (obl.kinds.has('notify-carlos')) await noticeToCarlos(env, 'notify', 'A message to {chat} was not sent: {reason}.', { chat: plan.targetName, reason: why ?? 'no rule allows it' });
  if (obl.kinds.has('tell-in-session')) {
    await env.record({ status: 'sending', ruleId });
    env.acted = true;
    const at = env.clock();
    const text = plan.source ? `Relayed from ${plan.source.name}: ${plan.text || '[media]'}` : plan.text;
    await postTalk(env.db, { eventId: env.event.id, kind: 'tell-in-session', text, at });
    await env.record({ status: 'posted', postedAt: at, ruleId });
    return { result: toolOk({ status: 'sent_to_panel' }), audit: env.audit };
  }
  return refuse('not-allowed', `Not allowed: ${why ?? 'no rule allows it'}.`);
}

async function ask(env: Env, plan: Plan, ruleId: string, reason: string, obl: Obligations): Promise<HandlerOutcome> {
  onlyKnown(obl, KNOWN.ask);
  await useQuestion(env);
  const proposed = proposedOf(env, plan);
  await env.record({ status: 'asking', ruleId, proposed, actingAs: actingOf(plan) });
  const trigger = triggerOf(env.event.doc.view);
    // From here the hook may act: a throw propagates as "may have acted".
  env.acted = true;
  const out = await env.onAsk({ event: env.event, claim: env.key, actor: plan.actor, actorIsCarlos: isCarlosTrust(plan.actor.trust), ruleId, reason, proposed, trigger, policy: env.policy, now: env.at });
    // askedAt: the expiry sweep expires the action 24 h from it (the approval's time is the panel's to update).
  if (out.status === 'asked_carlos') {
    await env.record({ status: 'asked', questionId: out.questionId, askedAt: env.at });
    return { result: toolOk({ status: 'asked_carlos', question_id: out.questionId }), audit: env.audit };
  }
  if (out.status === 'awaiting_approval') {
    await env.record({ status: 'awaiting-approval', approvalId: out.approvalId, askedAt: env.at });
    return { result: toolOk({ status: 'awaiting_approval' }), audit: env.audit };
  }
    // Nothing happened: the question's target stays for the next try.
  if (env.question !== null) await releaseQuestionTarget(env.db, env.question, env.key);
  if (out.status === 'rate-limited') return refuse('rate-limited', ASK_LIMIT_MESSAGE);
  return refuse('unavailable', "This needs Carlos's OK, and he could not be asked right now; nothing was done.");
}

// --- Messages to the owner (§5.5) --------------------------------------------------------------------

/** What a notice's own decision may ask for: each is met below. */
const NOTICE_OK = new Set(['verbatim', 'both-carlos-numbers', 'english']);

const fill = (template: string, vars: Record<string, string>): string => template.replace(/\{([a-z]+)\}/g, (_, k: string) => vars[k] ?? '');

/** What the notice path needs of a call's state. */
type NoticeEnv = Pick<Env, 'db' | 'openwa' | 'clock' | 'dir' | 'ruleset' | 'at' | 'facts' | 'record' | 'sends' | 'notices' | 'acted'> & { event: { id: string } };
/** The confirmation rule also reads the event it answers: its kind, chat and raw. */
type ReplyEnv = NoticeEnv & { event: { id: string; doc: Pick<KnownDoc, 'kind' | 'chatId' | 'raw'> } };

async function keepNotices(env: NoticeEnv): Promise<void> {
  await env.record({ notices: env.notices, checkAt: checkAtOf(entriesOf(env), env.clock()) });
}

/** A notice's record never fails the action it is about. */
async function keepNoticesQuietly(env: NoticeEnv): Promise<void> {
  try {
    await keepNotices(env);
  } catch {
    console.error('ottis-tools: a notice to Carlos could not be recorded');
  }
}

interface ToCarlos {
  kind: Notice['kind'];
  text: string;
    /** The words the `english` obligation checks. Attached originals stay as written (§5.5). */
  english: string;
    /** Who it is decided as: Ottis's own session (§4.3) unless given. */
  identity?: Identity;
  questionId?: string;
    /** Called once the verdict lets it go, before anything goes out; may return the final text, or false to stop (`skipped`). A throw stops it too (`failed`). */
  before?: (where: 'whatsapp' | 'panel') => Promise<string | false | undefined>;
}

/**
 * A message to the owner, decided as Ottis's own send to his first chat (§4.3), or as `identity`: allowed, it goes
 * with the obligations met; denied with tell-in-session, to the talk thread; any other verdict, an unmet
 * obligation or a too-long text and it is not sent. Kept as one entry of env.notices. Never throws.
 */
async function toCarlos(env: NoticeEnv, m: ToCarlos): Promise<Notice> {
  const notice: Notice = { kind: m.kind, status: 'skipped', ...(m.questionId ? { questionId: m.questionId } : {}) };
  env.notices.push(notice);
  try {
    const chats = carlosChats(env.dir);
    const main = chats[0];
    if (!main) {
      await keepNotices(env);
      return notice;
    }
    const request = sendRequest(
      { identity: m.identity ?? ottisIdentity(env.dir), chat: main._id, ottisRunning: env.facts.running, content: { hasSecrets: hasSecrets(m.text) }, carlosActiveInSession: env.facts.active },
      env.dir,
      env.at.toISOString(),
    );
    const d = decide(request, env.ruleset);
    const kinds = obligationsOf(d.obligations).kinds;
    notice.ruleId = d.ruleId;
    if (d.verdict === 'allow') {
      const signature = kinds.has('verbatim') ? signatureOf(env, main, request) : null;
      const sign = (t: string): string => (signature ? `${t}\n\n${signature}` : t);
      if (![...kinds].every((k) => NOTICE_OK.has(k)) || (kinds.has('english') && !isEnglish(m.english)) || sign(m.text).length > MAX_TEXT) {
        notice.status = 'refused';
        console.error(`ottis-tools: a notice to Carlos was not sent: ${d.ruleId} asks for what a notice cannot do`);
        await keepNotices(env);
        return notice;
      }
      const targets = (kinds.has('both-carlos-numbers') ? chats : [main]).map((c) => ({ chatId: c._id, waId: primaryWaId(c) })).filter((t): t is Target => t.waId !== null);
      const text = m.before ? await m.before('whatsapp') : undefined;
      if (text === false || (typeof text === 'string' && sign(text).length > MAX_TEXT)) {
        await keepNotices(env);
        return notice;
      }
      await sendEach(env, targets, { op: 'text', body: sign(text ?? m.text) }, async (s, done) => {
        notice.sends = s;
        notice.status = done ? overallOf(s).status : 'sending';
        await keepNotices(env);
      });
    } else if (d.verdict === 'deny' && kinds.has('tell-in-session')) {
      const text = m.before ? await m.before('panel') : undefined;
      if (text === false) {
        await keepNotices(env);
        return notice;
      }
      env.acted = true;
      await postTalk(env.db, { eventId: env.event.id, kind: 'notice', text: text ?? m.text, at: env.clock() });
      notice.status = 'posted';
      await keepNotices(env);
    } else await keepNotices(env);
  } catch {
    if (!notice.sends) notice.status = 'failed';
    console.error(`ottis-tools: a notice to Carlos failed (${m.kind})`);
    await keepNoticesQuietly(env);
  }
  return notice;
}

/** A fixed-template notice to the owner (§5.5): the template's own words are what must be English. */
function noticeToCarlos(env: NoticeEnv, kind: Notice['kind'], template: string, vars: Record<string, string>): Promise<Notice> {
  return toCarlos(env, { kind, text: fill(template, vars), english: template });
}

/** An answer to something the owner wrote, placed by the confirm-to-carlos rule: never into a chat that is not the owner's. */
async function replyToCarlos(env: ReplyEnv, kind: Notice['kind'], template: string, vars: Record<string, string>): Promise<Notice> {
  const text = fill(template, vars);
  if (env.event.doc.kind === 'carlos-session') {
    const notice: Notice = { kind, status: 'posted' };
    env.notices.push(notice);
    env.acted = true;
    try {
      await postTalk(env.db, { eventId: env.event.id, kind: 'notice', text, at: env.clock() });
    } catch {
      notice.status = 'failed';
    }
    await keepNoticesQuietly(env);
    return notice;
  }
  const own = eventChat(env.event, env.dir);
  const ownChat = own ? sendChatOf(env.dir, own) : null;
    // With the Stop switch off, the decided path says what goes.
  if (!own || !ownChat || !isCarlosChat(ownChat) || !env.facts.running) return noticeToCarlos(env, kind, template, vars);
  const notice: Notice = { kind, status: 'sending' };
  env.notices.push(notice);
  try {
    await sendEach(env, [{ chatId: ownChat._id, waId: own.waId }], { op: 'text', body: text }, async (s, done) => {
      notice.sends = s;
      notice.status = done ? overallOf(s).status : 'sending';
      await keepNotices(env);
    });
  } catch {
    if (!notice.sends) notice.status = 'failed';
    await keepNoticesQuietly(env);
  }
  return notice;
}

/** confirm-to-carlos: "Sent to <chat>: <first 80 characters>"; a session's post is confirmed without its words. */
async function confirmToCarlos(env: Env, plan: ChatPlan, poster: SendSession | null): Promise<void> {
  if (isCarlosChat(plan.sendChat)) return;
  if (poster) return void (await replyToCarlos(env, 'confirm', 'Sent to {chat}: a post from {session}', { chat: plan.targetName, session: sessionLabel(poster) }));
  await replyToCarlos(env, 'confirm', 'Sent to {chat}: {text}', { chat: plan.targetName, text: first(plan.text || '[media]', CONFIRM_CHARS) });
}

// --- Messages to the owner outside a call ----------------------------------------------------------

/** What a message to the owner outside a call came to. */
export interface CarlosDelivery {
    /** sent, unknown, failed, drafted: its WhatsApp copies; posted: the talk thread; skipped, refused: not sent. */
  status: Notice['status'];
    /** The copies that went out, one per owner chat. */
  copies: { chatId: string; key: string }[];
    /** True once anything may have gone out. */
  acted: boolean;
    /** WhatsApp attempts made. */
  attempts: number;
  /** The rule that decided it, when it was decided. */
  ruleId: string | null;
}

interface OutsideCall {
    /** The action the message is about: kept in its `notices` (the unknown-outcome sweep checks it); it must exist, else nothing is sent. */
  action: ClaimKey;
    /** The event a talk line is filed under: the action's own, unless given. */
  eventId?: string;
    /** The live policy. */
  policy: LoadedPolicy;
  now: Date;
}

export interface NoticeArgs extends OutsideCall {
    /** Fixed English words with {name} slots. */
  template: string;
  vars?: Record<string, string>;
  /** notify unless given. */
  kind?: Notice['kind'];
}

export interface ReplyArgs extends NoticeArgs {
    /** The owner event being answered: where the owner wrote decides where the reply goes. */
  answering: { id: string; kind: EventKind; chatId: string | null; raw: Record<string, unknown> };
}

export interface MessageArgs extends OutsideCall {
  kind: Notice['kind'];
  text: string;
  english: string;
  identity?: Identity;
  questionId?: string;
  before?: ToCarlos['before'];
}

const NOT_SENT = (status: Notice['status']): CarlosDelivery => ({ status, copies: [], acted: false, attempts: 0, ruleId: null });

/** A notice env on the stored action, or null when the action is not there. */
/** The action's sends and notices as stored, written back whole. Precondition: one writer per action at a time. */
async function outsideEnv(deps: SendDeps, a: OutsideCall, eventId: string): Promise<NoticeEnv | null> {
  const db = deps.db();
  const actions = db.collection<Record<string, unknown>>(ACTIONS);
  const key = { eventId: a.action.eventId, toolUseId: a.action.toolUseId };
  const doc = await actions.findOne(key, { projection: { sends: 1, notices: 1 } });
  if (!doc) return null;
  const [running, active] = await Promise.all([ottisRunning(() => db), carlosActiveInSession(db, a.now)]);
  return {
    db,
    openwa: deps.openwa,
    clock: deps.now ?? (() => new Date()),
    dir: a.policy.directory as SendDirectory,
    ruleset: a.policy.ruleset,
    at: a.now,
    facts: { running, active },
    record: async (fields) => {
      await actions.updateOne(key, { $set: fields });
    },
    sends: Array.isArray(doc.sends) ? (doc.sends as SendEntry[]) : [],
    notices: Array.isArray(doc.notices) ? (doc.notices as Notice[]) : [],
    acted: false,
    event: { id: eventId },
  };
}

async function outside(deps: SendDeps, a: OutsideCall, eventId: string, send: (env: NoticeEnv) => Promise<Notice>): Promise<CarlosDelivery> {
  let env: NoticeEnv | null;
  try {
    env = await outsideEnv(deps, a, eventId);
  } catch {
    console.error('ottis-tools: a message to Carlos could not be prepared; nothing was sent');
    return NOT_SENT('failed');
  }
  if (!env) return NOT_SENT('skipped');
  const notice = await send(env);
  const copies = (notice.sends ?? []).filter((s) => s.status === 'sent' && typeof s.key === 'string').map((s) => ({ chatId: s.chatId, key: s.key as string }));
  return { status: notice.status, copies, acted: env.acted, attempts: notice.sends?.length ?? 0, ruleId: notice.ruleId ?? null };
}

/** A fixed-template notice to the owner about an action, outside any call; decided as Ottis's own send on the live policy and facts. Never throws. */
export function noticeCarlos(deps: SendDeps, args: NoticeArgs): Promise<CarlosDelivery> {
  return outside(deps, args, args.eventId ?? args.action.eventId, (env) => noticeToCarlos(env, args.kind ?? 'notify', args.template, args.vars ?? {}));
}

/** A fixed-template answer to an owner event, placed by the confirm-to-carlos rule, kept on `action`. Never throws. */
export function replyCarlos(deps: SendDeps, args: ReplyArgs): Promise<CarlosDelivery> {
  const { answering } = args;
    // The env itself gains the event's fields (not a copy): `acted` must be read back from it.
  return outside(deps, args, answering.id, (env) =>
    replyToCarlos(Object.assign(env, { event: { id: answering.id, doc: { kind: answering.kind, chatId: answering.chatId, raw: answering.raw } } }), args.kind ?? 'confirm', args.template, args.vars ?? {}),
  );
}

/** Any text to the owner, decided as toCarlos does (its `before` stores the question). Never throws. */
export function messageCarlos(deps: SendDeps, args: MessageArgs): Promise<CarlosDelivery> {
  const { kind, text, english, identity, questionId, before } = args;
  return outside(deps, args, args.eventId ?? args.action.eventId, (env) =>
    toCarlos(env, { kind, text, english, ...(identity ? { identity } : {}), ...(questionId ? { questionId } : {}), ...(before ? { before } : {}) }),
  );
}

// --- The handlers ----------------------------------------------------------------------------------

interface EnvInit {
  db: Db;
  event: KnownEvent;
  key: ClaimKey;
  input: Record<string, unknown>;
  at: Date;
  policy: LoadedPolicy;
  as: ActingAs | null;
  audit: HandlerAudit;
  record: (fields: Record<string, unknown>) => Promise<void>;
}

function makeEnv(deps: SendDeps, o: EnvInit): Env {
  return {
    ...o,
    openwa: deps.openwa,
    onAsk: deps.onAsk ?? ASK_NOT_BUILT,
    clock: deps.now ?? (() => new Date()),
    dir: o.policy.directory as SendDirectory,
    ruleset: o.policy.ruleset,
    carlosEvent: isCarlosTrust(o.event.actor.trust),
    acted: false,
    question: null,
    me: null,
    facts: { running: false, active: false },
    sends: [],
    notices: [],
    mediaDir: deps.mediaDir ?? MEDIA_DIR,
  };
}

/** Runs one tool. A refusal or a failure before anything may have gone out is answered and kept; after, it propagates. */
async function run(env: Env, tool: 'send_message' | 'relay', waiting: string | null): Promise<HandlerOutcome> {
  try {
    return tool === 'send_message' ? await sendMessage(env) : await relay(env);
  } catch (err) {
    if (err instanceof Refusal || !env.acted) {
      const result = err instanceof Refusal ? err.result : toolError('unavailable');
      if (!(err instanceof Refusal)) console.error(`ottis-tools: ${tool} failed before sending (${err instanceof Error ? err.name : 'unknown'}); nothing was done`);
      const fields = err instanceof Refusal || waiting === null ? { status: 'refused', code: result.is_error ? result.content.error : 'refused' } : { status: waiting };
      try {
        await env.record(fields);
      } catch {
                // The action keeps its last status; the call's result is still kept by the settle step.
      }
      return { result, audit: env.audit };
    }
    throw err; // it may have acted: tools/call.ts answers so, and keeps that answer for a repeat
  }
}

function handler(tool: 'send_message' | 'relay', deps: SendDeps): ToolHandler {
  return async (ctx) => {
    const audit: HandlerAudit = { actor: ctx.actor };
    const claim = ctx.event.claim;
        // An act call always holds a claim and runs only on a loaded policy (tools/call.ts).
    if (!claim || !ctx.policy || !ctx.policyOk) return { result: toolError('unavailable'), audit };
    const db = deps.db();
    const env = makeEnv(deps, { db, event: ctx.event, key: claim, input: ctx.input, at: ctx.now, policy: ctx.policy, as: null, audit, record: (fields) => updateClaim(db, claim, fields) });
    return run(env, tool, null);
  };
}

/**
 * A session's post, under its own session-request event: decided as that session (never the caller's choice),
 * with no recipient guard; its action row holds no claim, so it is written by its key. A throw means
 * something may have gone out (docs/phase-2b.md §6).
 */
export async function postForSession(deps: SendDeps, a: { event: KnownEvent; key: ClaimKey; input: Record<string, unknown>; policy: LoadedPolicy; now: Date }): Promise<HandlerOutcome> {
  const db = deps.db();
  const audit: HandlerAudit = { actor: auditActor(a.event.actor) };
  if (a.event.doc.kind !== 'session-request') return { result: toolError('unavailable'), audit };
  const record = async (fields: Record<string, unknown>): Promise<void> => {
    await db.collection(ACTIONS).updateOne({ eventId: a.key.eventId, toolUseId: a.key.toolUseId }, { $set: fields });
  };
  const identity = eventIdentity(a.event, a.policy.directory as SendDirectory);
  const env = makeEnv(deps, { db, event: a.event, key: a.key, input: a.input, at: a.now, policy: a.policy, as: { identity }, audit, record });
  return run(env, 'send_message', null);
}

/** The send tools, for tools/handlers/index.ts. */
export function sendHandlers(deps: SendDeps): ToolHandlers {
  return Object.freeze({ send_message: handler('send_message', deps), relay: handler('relay', deps) });
}

/** What redecide answers when the action is not (or no longer) waiting. */
export const NOT_WAITING_MESSAGE = 'That action is not waiting to be decided; nothing was done.';

/** Who may decide a waiting action again; anything else is refused. */
export type RedecideAs =
    /** A release of a held action: the acting identity kept when it was held, nothing recomputed. */
  | { mode: 'original' }
    /** The owner's yes to the question this action asked: the WhatsApp identity. */
  | { mode: 'carlos'; questionId: string }
    /** The owner's approval of this action in the panel: the session identity. */
  | { mode: 'carlos'; approvalId: string };

export interface RedecideArgs {
    /** The waiting action: its claim key, as stored on it. */
  action: ClaimKey;
    /** The event it was proposed under (it must be action.eventId). */
  event: KnownEvent;
  as: RedecideAs;
    /** The live policy. */
  policy: LoadedPolicy;
  now: Date;
}

interface WaitingDoc {
  status: string;
  actingAs?: unknown;
  questionId?: unknown;
  approvalId?: unknown;
}

/** The identity a redecision acts as, or null when `as` does not fit this action. */
function redecideAs(as: RedecideAs, doc: WaitingDoc, dir: SendDirectory): ActingAs | null {
  if (as?.mode === 'original') {
    const kept = doc.actingAs as { identity?: unknown; replyToAddressed?: unknown } | undefined;
    const identity = kept?.identity as Identity | undefined;
    if (doc.status !== 'held' || typeof identity?.channel !== 'string') return null;
    return { identity, ...(typeof kept?.replyToAddressed === 'boolean' ? { replyToAddressed: kept.replyToAddressed } : {}) };
  }
  if (as?.mode === 'carlos' && 'questionId' in as) {
    const waId = dir.carlos?.waIds[0];
    if (doc.status !== 'asked' || typeof as.questionId !== 'string' || doc.questionId !== as.questionId || !waId) return null;
    return { identity: { channel: 'whatsapp', waId, forwarded: false } };
  }
  if (as?.mode === 'carlos' && 'approvalId' in as) {
    if (doc.status !== 'awaiting-approval' || typeof as.approvalId !== 'string' || doc.approvalId !== as.approvalId) return null;
    return { identity: { channel: 'session' } };
  }
  return null;
}

/**
 * Decides a held or asked action again from its stored `proposed`, acting as a call would; the recipient guard
 * is not run again. Who acts is never the caller's choice (RedecideAs). The action is taken once (status
 * checking, redecidedAt): a second redecide, or one of an action no longer waiting, answers unavailable.
 * A failure before anything went out puts the action back as waiting; after, it propagates. A crashed
 * `checking` is put back by the expiry sweep (nothing goes out while an action says checking).
 * Approvals, in this order (docs/phase-2b.md §7; only `_id`, `status`, `actionId`, `approvedBy`, `approvedAt`
 * are read): the panel sets `approved` (TOTP checked); with the Stop switch off redecide answers
 * unavailable and nothing changes; else it claims the approval approved -> executing with a nonce of its
 * own, only for this action, the owner user and an approvedAt under 15 minutes old; then takes the action;
 * once it ran: `executed`, or back to `approved` when nothing went out (both writes match the nonce). A run
 * held by the Stop switch is not a use: the approval stays `approved`.
 */
export async function redecide(deps: SendDeps, args: RedecideArgs): Promise<HandlerOutcome> {
  const db = deps.db();
  const actions = db.collection<Record<string, unknown>>(ACTIONS);
  const audit: HandlerAudit = {};
  const notWaiting = { result: toolError('unavailable', NOT_WAITING_MESSAGE), audit };
  if (args.event.id !== args.action.eventId) return notWaiting;
  const doc = await actions.findOne(
    { eventId: args.action.eventId, toolUseId: args.action.toolUseId },
    { projection: { _id: 1, tool: 1, status: 1, proposed: 1, actingAs: 1, questionId: 1, approvalId: 1, notices: 1, ruleId: 1, reason: 1, shadow: 1 } },
  );
  const proposed = doc?.proposed as ProposedAction | undefined;
  const status = doc?.status;
  if (!doc || typeof status !== 'string' || !WAITING_STATUSES.includes(status) || (proposed?.tool !== 'send_message' && proposed?.tool !== 'relay') || doc.tool !== proposed.tool) return notWaiting;
    // Made in shadow, and the mode is another: it never goes out (the sweeps expire it).
  if (shadowBarred(deps.mode, doc)) return notWaiting;
  const as = redecideAs(args.as, { ...doc, status }, args.policy.directory as SendDirectory);
  if (!as) return { result: toolError('not-allowed', 'Not allowed: that is not who may decide this action again; nothing was done.'), audit };
    // The approval first: approved -> executing, once, for this very action.
  const approvalId = args.as.mode === 'carlos' && 'approvalId' in args.as ? args.as.approvalId : null;
  const approvals = db.collection<Record<string, unknown>>(APPROVALS);
  const nonce = randomUUID();
  const release = async (): Promise<void> => {
    if (approvalId !== null) await approvals.updateOne({ _id: approvalId, status: 'executing', claimNonce: nonce } as never, { $set: { status: 'approved' }, $unset: { executingAt: '', claimNonce: '' } });
  };
  if (approvalId !== null) {
    if (!(await ottisRunning(() => db))) return { result: toolError('unavailable', STOPPED_MESSAGE), audit };
    const carlos = await carlosUserId(db, args.now);
    if (!carlos) return { result: toolError('unavailable', NOT_APPROVED_MESSAGE), audit };
    const actionId = doc._id instanceof ObjectId ? doc._id.toHexString() : String(doc._id);
    const fresh = { $gte: new Date(args.now.getTime() - APPROVAL_FRESH_MS), $lte: new Date(args.now.getTime() + MAX_FUTURE_MS) };
    const claimed = await approvals.updateOne({ _id: approvalId, actionId, status: 'approved', approvedBy: { $in: idForms(carlos) }, approvedAt: fresh } as never, {
      $set: { status: 'executing', executingAt: args.now, claimNonce: nonce },
    });
    if (claimed.modifiedCount !== 1) return { result: toolError('unavailable', NOT_APPROVED_MESSAGE), audit };
  }
  const held = Array.isArray(doc.notices) ? doc.notices.length : 0;
  const took = await actions.updateOne({ _id: doc._id, status } as never, { $set: { status: 'checking', redecidedAt: args.now, checkingFrom: status, checkingNotices: held } });
  if (took.modifiedCount !== 1) {
    await release();
    return notWaiting;
  }
  let last: string = 'checking';
  let hold: { ruleId: unknown; reason: unknown } | null = null;
  const record = async (fields: Record<string, unknown>): Promise<void> => {
        // Out of checking by any road: nothing is left to put it back to.
    const out = typeof fields.status === 'string' && fields.status !== 'checking';
    await actions.updateOne({ _id: doc._id } as never, out ? { $set: fields, $unset: { checkingFrom: '', checkingNotices: '' } } : { $set: fields });
    if (typeof fields.status === 'string') {
      last = fields.status;
      hold = fields.status === 'held' ? { ruleId: fields.ruleId, reason: fields.reason } : null;
    }
  };
  const env = makeEnv(deps, { db, event: args.event, key: args.action, input: proposed.input, at: args.now, policy: args.policy, as, audit, record });
    // The notices it already holds stay: notices are written whole.
  if (Array.isArray(doc.notices)) env.notices = doc.notices as Notice[];
  if (proposed.tool === 'relay') env.expect = { text: proposed.text, kind: proposed.from?.kind ?? 'text' };
  if (approvalId === null) return run(env, proposed.tool, status);
  try {
    return await run(env, proposed.tool, status);
  } finally {
        // Held by the Stop switch: the action waits for its approval again, as it was.
    if (last === 'held' && (await heldByStop(db, hold).catch(() => true))) {
      const restore: Record<string, unknown> = { status };
      const drop: Record<string, ''> = { heldUntil: '' };
      for (const f of ['ruleId', 'reason', 'actingAs']) {
        if (f in doc) restore[f] = doc[f];
        else drop[f] = '';
      }
      const back = await actions.updateOne({ _id: doc._id, status: 'held' } as never, { $set: restore, $unset: drop }).catch(() => null);
      if (back?.modifiedCount === 1) last = status;
    }
        // Used, unless nothing went out and the action waits again.
    if (last === status) await release().catch(() => undefined);
    else await approvals.updateOne({ _id: approvalId, status: 'executing', claimNonce: nonce } as never, { $set: { status: 'executed', executedAt: env.clock() } }).catch(() => undefined);
  }
}

/** The Stop switch's own rule (rules/defaults/send.json, locked). */
const OTTIS_DOWN_RULE = 'rule:send.ottis-down';

/** Whether a hold is the Stop switch's: its rule, the relay's ottis-down, or the switch off now. */
async function heldByStop(db: Db, hold: { ruleId: unknown; reason: unknown } | null): Promise<boolean> {
  if (hold?.ruleId === OTTIS_DOWN_RULE || hold?.reason === 'ottis-down') return true;
  return !(await ottisRunning(() => db));
}

/** An approval is run only this soon after it was approved. */
export const APPROVAL_FRESH_MS = 15 * 60 * 1000;
/** What redecide answers with the Stop switch off: the approval stays approved for later. */
export const STOPPED_MESSAGE = 'Ottis is stopped; the approval stays approved and nothing was done.';

/** What redecide answers for an approval that is not `approved` (or was used already). */
export const NOT_APPROVED_MESSAGE = 'That approval is not approved, or was used already; nothing was done.';
