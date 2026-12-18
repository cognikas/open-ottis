// The session API (docs/phase-2b.md §3, §6.1 to §6.3), session tokens only, each route with its scope: ask-carlos, post, post-file, posts/:request_id, inbox, inbox/ack, media/:id.
// The session id comes from the token's binding, never the request; a request that may act gets one session-request event (requests.ts) and a session's text never reaches the model (hidden.ts). A post is decided by the send engine as the session (send.ts postForSession) and never goes to the owner's chats or an excluded person's.
// File posts: one body read per session and UPLOADS_AT_ONCE in all (503), only while the session's waiting files stay under UPLOAD_WAIT_MAX_BYTES (429); a long poll re-checks its token every RECHECK_MS. A session.call audit entry is written per request (not inbox reads, acks or found statuses); one that acted without an entry raises tools.audit-failed.
import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { Route, RouteContext } from '../app.ts';
import { sendDenial } from '../app.ts';
import { EVENT_ID, inputHash, RULE_ID } from '../audit.ts';
import type { AuditEntry, AuditResult, AuditWriter } from '../audit.ts';
import { DIRECTORY_CHAT, MSG } from '../defs/index.ts';
import { errorLine, toolsAjv } from '../defs/validate.ts';
import type { ToolResult } from '../errors.ts';
import { HTTP_ERRORS } from '../errors.ts';
import type { HttpErrorCode } from '../errors.ts';
import { ACTIONS } from '../events/model.ts';
import type { Directory, KnownEvent } from '../events/model.ts';
import { sealKeyFrom } from '../events/seal.ts';
import type { HandlerAudit } from '../call.ts';
import { askForSession } from '../handlers/ask.ts';
import type { SendChat, SendDirectory, SendSession } from '../handlers/facts.ts';
import { markInboxRead, primaryWaId } from '../handlers/facts.ts';
import { isCarlosChat } from '../handlers/guard.ts';
import { isExcludedChat } from '../handlers/ids.ts';
import { shadowStamp } from '../handlers/shadow.ts';
import { ASK_LIMIT_MESSAGE, postForSession } from '../handlers/send.ts';
import type { AskHook, SendDeps } from '../handlers/send.ts';
import { MAX_FILE_BODY, readCapped, sendBytes, sendJson } from '../http.ts';
import type { OpenWa, OpenWaMode } from '../openwa/types.ts';
import { MAX_FILE_NAME } from '../openwa/types.ts';
import type { LoadedPolicy, PolicyHolder } from '../policy.ts';
import type { GateResult, TokenNeed, ToolsCaller } from '../tokens.ts';
import { hasHiddenCharacters } from 'ottis/policy/proposals';
import { ACK_MAX, ackItems, createReads, INBOX_POLL_MS, ITEM_ID, kindsFor, MAX_WAIT_S, mediaInInbox, unreadPage } from './inbox.ts';
import { createMediaSweep, forgetUpload, isMediaId, MEDIA, MEDIA_DIR, readMedia, saveUpload, UPLOAD_KEEP_MS } from './media.ts';
import type { MediaDoc } from './media.ts';
import { createInboxRelease } from './release.ts';
import {
  ASKS_PER_DAY,
  ASKS_PER_HOUR,
  askCounts,
  askRetryAfter,
  POST_ROW,
  postCount,
  postRetryAfter,
  POSTS_PER_HOUR,
  RequestRefused,
  sessionLock,
  sessionRequestEvent,
  settleRequest,
} from './requests.ts';
import type { SessionRequest } from './requests.ts';
import { nameFits, sniffUpload } from './sniff.ts';

export interface SessionApiDeps {
  db: () => Db;
  openwa: OpenWa;
  /** OTTIS_OPENWA_MODE (SendDeps.mode). */
  mode: OpenWaMode;
  policy: PolicyHolder;
  audit: AuditWriter;
  raise: RaiseAlert;
  /** The audit key: the input hash and the events' seal key derive from it. */
  hashKey: () => string;
  /** onAsk: a post the rules ask about becomes a code-built question. */
  onAsk: AskHook;
  /** The token step again, as no new use (the gate's check with count false): a long poll's token while it waits. */
  recheck: (authorization: unknown, need: TokenNeed) => Promise<GateResult>;
  /** The media store's directory (MEDIA_DIR unless given: tests). */
  mediaDir?: string;
  now?: () => Date;
  /** How often a long poll looks again (tests). */
  pollMs?: number;
  /** How often a long poll checks its token again (tests). */
  recheckMs?: number;
}

/** File bodies read at once, all sessions together (one per session). */
export const UPLOADS_AT_ONCE = 2;
/** A session's files waiting for the owner (held or asked posts) may hold at most this much. */
export const UPLOAD_WAIT_MAX_BYTES = 64 * 1024 * 1024;
/** A long poll checks its token again at least this often. */
export const RECHECK_MS = 5000;
/** What a session waits before another file post when all upload slots are taken. */
const UPLOAD_RETRY_S = 5;
/** The 64 MiB cap's Retry-After once the oldest waiting upload is past UPLOAD_KEEP_MS (a late approval keeps it). */
const LATE_RETRY_S = 600;

/** A status still waiting on the owner or the rules: a file post keeps its upload while it waits. */
const WAITING = new Set(['held', 'asked_carlos', 'awaiting_approval']);
/** A request the engine answered with an error: its HTTP status. */
const TOOL_STATUS: Readonly<Record<string, number>> = Object.freeze({
  'invalid-input': 400,
  'not-english': 400,
  'unknown-chat': 400,
  'unknown-message': 400,
  'recipient-not-allowed': 403,
  'not-allowed': 403,
  'no-leak': 403,
  duplicate: 409,
  'rate-limited': 429,
  'cap-reached': 429,
  unavailable: 503,
});
/** What a session is told when the engine refuses its post: its own words, never the engine's model-facing ones. */
const POST_ERRORS: Readonly<Record<string, string>> = Object.freeze({
  'invalid-input': 'This post cannot be sent as it is (too long once signed, or not a post that chat takes); nothing was sent.',
  'not-english': 'That chat takes posts in English only; nothing was sent.',
  'unknown-chat': 'There is no chat with that id; nothing was sent.',
  'unknown-message': 'That message is not there; nothing was sent.',
  'recipient-not-allowed': 'Posts never go to that chat; nothing was sent.',
  'not-allowed': 'The rules do not allow this post; nothing was sent.',
  'no-leak': 'The post names something that may not go to that chat; nothing was sent.',
  duplicate: 'The same post already went to that chat in the last 30 minutes; it is not sent again.',
  'rate-limited': 'Too many messages to that chat, or in all, for now; nothing was sent. Try again later.',
  'cap-reached': 'Too many messages for now; nothing was sent. Try again later.',
  unavailable: 'It cannot be sent right now; nothing was sent. Try again later.',
});
const ASK_LIMITED = `Carlos would have to be asked about this post, and this session asked him as often as it may for now (${ASKS_PER_HOUR} an hour, ${ASKS_PER_DAY} a day); nothing was sent.`;
/** A rule's reason, as the engine names it in a refusal ("Not allowed: do-not-contact."). */
const NOT_ALLOWED_REASON = /^Not allowed: ([a-z0-9]+(-[a-z0-9]+)*)\.$/;
/** The engine's per-recipient window (limits.ts, 10 minutes): an engine rate limit is over by then. */
const ENGINE_RETRY_S = 600;
const UNKNOWN_MESSAGE = 'It may have gone out; it is never sent again. Nothing more to do.';
const DRAFT_MESSAGE = 'Shadow mode: kept as a draft, nothing was sent.';
/** A file name a session may not use, beside the shared hidden-character rule: any control (tab and line feed too), the Braille blank, a slash. */
const NOT_IN_FILE_NAME = /[\p{Cc}\u2800/\\]/u;
/** What GET posts/:request_id answers for each status of the post's action. */
const POST_STATUS: Readonly<Record<string, 'waiting' | 'sent' | 'drafted' | 'refused' | 'expired' | 'rejected' | 'unknown'>> = Object.freeze({
  claimed: 'waiting',
  checking: 'waiting',
  asking: 'waiting',
  held: 'waiting',
  asked: 'waiting',
  'awaiting-approval': 'waiting',
  sending: 'waiting',
  sent: 'sent',
  // Shadow mode: kept as a draft (DRAFT_MESSAGE).
  drafted: 'drafted',
  unknown: 'unknown',
  refused: 'refused',
  failed: 'refused',
  expired: 'expired',
  rejected: 'rejected',
});

const ajv = toolsAjv();
const text = (min: number, max: number) => ({ type: 'string', minLength: min, maxLength: max, safeText: true });
const checkAsk = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['text'],
  properties: { text: text(1, 1000), options: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: text(1, 60) } },
});
const checkPost = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['chat_id', 'text'],
  properties: { chat_id: { type: 'string', maxLength: 120, pattern: DIRECTORY_CHAT }, text: text(1, 4000) },
});
const checkAck = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['ids'],
  properties: { ids: { type: 'array', minItems: 1, maxItems: ACK_MAX, uniqueItems: true, items: { type: 'string', maxLength: 40, pattern: ITEM_ID } } },
});
const IS_DIRECTORY_CHAT = new RegExp(DIRECTORY_CHAT);
const IS_MSG = new RegExp(MSG);
const IS_RULE_ID = new RegExp(RULE_ID);
const IS_EVENT_ID = new RegExp(EVENT_ID);
const WAIT = /^(0|[1-9][0-9]?)$/;

type AuditedRequest = 'ask-carlos' | 'post' | 'post-file' | 'media' | 'post-status';
/** What a session.call entry records of a request. */
type Fields = { status: number; error?: string | null; eventId?: string | null; questionId?: string | null; mediaId?: string | null; targetChatId?: string | null; outcome?: 'drafted' } & Partial<
  Pick<HandlerAudit, 'verdict' | 'ruleId' | 'messageIds'>
>;
/** A refusal to answer and keep: the status, the error code, the session's message, and headers. */
interface Refused {
  status: number;
  error: string;
  message: string;
  headers?: Record<string, string>;
}

/** The engine's decision, for the audit: the fields of 5.8 a post has, each only in its shape. */
function decided(a: HandlerAudit | undefined): Partial<Fields> {
  if (!a) return {};
  return {
    verdict: a.verdict ?? null,
    ruleId: typeof a.ruleId === 'string' && IS_RULE_ID.test(a.ruleId) ? a.ruleId : null,
    messageIds: (a.messageIds ?? []).filter((k) => IS_MSG.test(k)).slice(0, 4),
    ...(typeof a.targetChatId === 'string' && IS_DIRECTORY_CHAT.test(a.targetChatId) ? { targetChatId: a.targetChatId } : {}),
    ...(a.drafted ? { outcome: 'drafted' as const } : {}),
  };
}

/** A file name a session may post under, or null: the adapter's length, no leading dot or edge spaces, no hidden characters (hasHiddenCharacters), control, Braille blank or slash. */
export function fileName(v: string | null): string | null {
  if (v === null || v.length === 0 || v.length > MAX_FILE_NAME || v.trim() !== v || v.startsWith('.') || hasHiddenCharacters(v) || NOT_IN_FILE_NAME.test(v)) return null;
  return v;
}

/** The one value of a query parameter, or null (absent or repeated); undefined when any other parameter is there. */
function queryOf(q: URLSearchParams, allowed: readonly string[]): Record<string, string | null> | undefined {
  for (const k of q.keys()) if (!allowed.includes(k)) return undefined;
  return Object.fromEntries(
    allowed.map((k) => {
      const all = q.getAll(k);
      return [k, all.length === 1 ? (all[0] as string) : null];
    }),
  );
}

const fail = (res: RouteContext['res'], status: number, error: string, message: string, headers: Record<string, string> = {}): void => sendJson(res, status, { error, message }, headers);
const httpFail = (res: RouteContext['res'], code: HttpErrorCode, message?: string, headers: Record<string, string> = {}): void =>
  fail(res, HTTP_ERRORS[code].status, code, message ?? HTTP_ERRORS[code].message, headers);
const answer = (res: RouteContext['res'], r: Refused): void => fail(res, r.status, r.error, r.message, r.headers ?? {});
const chatOrNull = (id: unknown): string | null => (typeof id === 'string' && id.length <= 120 && IS_DIRECTORY_CHAT.test(id) ? id : null);

/** The upload slots: a file body is read only with a slot, one per session and `max` in all. take() returns the slot's release, or null when none is free. */
export function createUploadSlots(max = UPLOADS_AT_ONCE) {
  const taken = new Set<string>();
  return {
    take(sessionId: string): (() => void) | null {
      if (taken.size >= max || taken.has(sessionId)) return null;
      taken.add(sessionId);
      let done = false;
      return () => {
        if (!done) taken.delete(sessionId);
        done = true;
      };
    },
    count: (): number => taken.size,
  };
}

/** The bytes of a session's uploads still kept (its posts waiting for the owner), and when the oldest is gone at the latest. */
async function waitingUploads(db: Db, sessionId: string): Promise<{ bytes: number; oldest: Date | null }> {
  const rows = await db
    .collection<MediaDoc>(MEDIA)
    .find({ kind: 'upload', sessionId, gone: { $exists: false }, draft: { $exists: false } } as never, { projection: { size: 1, at: 1 } })
    .toArray();
  let bytes = 0;
  let oldest: Date | null = null;
  for (const r of rows) {
    bytes += Number.isSafeInteger(r.size) ? r.size : 0;
    if (r.at instanceof Date && (!oldest || r.at < oldest)) oldest = r.at;
  }
  return { bytes, oldest };
}

export function createSessionApi(deps: SessionApiDeps) {
  const now = deps.now ?? (() => new Date());
  const mediaDir = deps.mediaDir ?? MEDIA_DIR;
  const store = (db: Db) => ({ db, dir: mediaDir });
  const send: SendDeps = { db: deps.db, openwa: deps.openwa, mode: deps.mode, raise: deps.raise, onAsk: deps.onAsk, mediaDir, ...(deps.now ? { now: deps.now } : {}) };
  const sealKey = sealKeyFrom(deps.hashKey);
  const locked = sessionLock();
  const reads = createReads();
  const slots = createUploadSlots();
  const sweep = createMediaSweep({ dir: mediaDir, db: deps.db, ...(deps.now ? { now: deps.now } : {}) });
  const release = createInboxRelease({ db: deps.db, send, audit: deps.audit, policy: deps.policy, sealKey, ...(deps.now ? { now: deps.now } : {}) });
  const pollMs = deps.pollMs ?? INBOX_POLL_MS;
  const recheckMs = deps.recheckMs ?? RECHECK_MS;

  /** The loaded policy and the caller's own session on it, or a refusal. */
  function bound(ctx: RouteContext): { policy: LoadedPolicy; dir: SendDirectory; session: SendSession } | Refused {
    const state = deps.policy.state();
    if (!state.ok || !state.snapshot) return { status: 503, error: 'unavailable', message: 'The policy is not loaded; nothing was done.' };
    const dir = state.snapshot.directory as SendDirectory;
    const session = dir.session(ctx.caller.sessionId);
    // The token step checked the binding on the database; this is the same session on the policy in use.
    if (!session || session.kind === 'ottis' || session._id !== ctx.caller.sessionId) return { status: 403, error: 'forbidden', message: 'This session is not in the directory; nothing was done.' };
    return { policy: state.snapshot, dir, session };
  }

  /** What a post may never go to, checked before anything is made: a chat not in the directory, the owner's chats, an excluded person's chat. The rest is the engine's. */
  function postTarget(dir: SendDirectory, chatId: string): { chat: SendChat } | Refused {
    const chat = dir.chat(chatId);
    if (!chat) return { status: 400, error: 'unknown-chat', message: 'There is no chat with that id; nothing was sent.' };
    if (isCarlosChat(chat)) return { status: 403, error: 'recipient-not-allowed', message: 'Posts never go to Carlos’s own chats (ask him with ask-carlos); nothing was sent.' };
    if (isExcludedChat(dir, { waId: primaryWaId(chat) ?? '', chat })) return { status: 403, error: 'not-allowed', message: 'The rules do not allow this post (excluded-person); nothing was sent.' };
    return { chat };
  }

  /** Writes the request's session.call entry; one that acted and could not be kept raises tools.audit-failed. */
  async function audit(caller: ToolsCaller, request: AuditedRequest, fields: Fields, input?: unknown, acted = fields.status === 200 || fields.status === 202): Promise<void> {
    let hash: string | null = null;
    try {
      hash = input === undefined ? null : inputHash(input, deps.hashKey());
    } catch {
      hash = null; // the audit key could not be read: the entry still says what happened
    }
    let written: AuditResult;
    try {
      written = await deps.audit({
        at: now(),
        type: 'session.call',
        request,
        caller: { tokenId: caller.id, kind: 'session' },
        sessionId: caller.sessionId,
        eventId: null,
        error: null,
        inputHash: hash,
        ...fields,
      } as unknown as AuditEntry);
    } catch {
      written = 'failed';
    }
    // As tools/call.ts: the request may have acted with no audit entry to show for it.
    if (written !== 'written' && acted) await deps.raise('tools.audit-failed', { tokenId: caller.id, sessionId: caller.sessionId, code: `session.${request}` }).catch(() => false);
  }

  /** Answers a refusal before any event was made, and keeps it. */
  async function refuseEarly(ctx: RouteContext, request: AuditedRequest, r: Refused, fields: Partial<Fields> = {}, input?: unknown): Promise<void> {
    answer(ctx.res, r);
    await audit(ctx.caller, request, { ...fields, status: r.status, error: r.error }, input);
  }

  /** A new session-request event, or null (its actor did not resolve to the session: answered 403). */
  async function newRequest(ctx: RouteContext, b: { policy: LoadedPolicy; session: SendSession }, request: SessionRequest): Promise<KnownEvent | null> {
    try {
      return await sessionRequestEvent(deps.db(), sealKey(), { caller: ctx.caller, session: b.session, request, directory: b.policy.directory as Directory, now: ctx.now });
    } catch (err) {
      if (err instanceof RequestRefused) httpFail(ctx.res, 'forbidden', 'This session cannot make requests now; nothing was done.');
      else throw err;
      return null;
    }
  }

  const askLimited = async (db: Db, sessionId: string, at: Date): Promise<Refused> => ({
    status: 429,
    error: 'rate-limited',
    message: `At most ${ASKS_PER_HOUR} questions an hour and ${ASKS_PER_DAY} a day, those about this session's posts included; nothing was asked.`,
    headers: { 'Retry-After': String(await askRetryAfter(db, sessionId, at)) },
  });
  const postLimited = async (db: Db, sessionId: string, at: Date): Promise<Refused> => ({
    status: 429,
    error: 'rate-limited',
    message: `At most ${POSTS_PER_HOUR} posts an hour; nothing was sent.`,
    headers: { 'Retry-After': String(await postRetryAfter(db, sessionId, at)) },
  });

  // --- ask-carlos --------------------------------------------------------------------------------

  async function askCarlos(ctx: RouteContext): Promise<void> {
    if (!checkAsk(ctx.body)) return refuseEarly(ctx, 'ask-carlos', { status: 400, error: 'invalid-input', message: errorLine(checkAsk.errors) }, {}, ctx.body ?? null);
    const body = ctx.body as { text: string; options?: string[] };
    const b = bound(ctx);
    if ('error' in b) return refuseEarly(ctx, 'ask-carlos', b, {}, body);
    const db = deps.db();
    // Under the session's lock to the end: the limits count the questions asked, so two at once never both pass the last slot.
    const fields = await locked(b.session._id, async (): Promise<Fields> => {
      const c = await askCounts(db, b.session._id, ctx.now);
      if (c.hour >= ASKS_PER_HOUR || c.day >= ASKS_PER_DAY) {
        const r = await askLimited(db, b.session._id, ctx.now);
        answer(ctx.res, r);
        return { status: 429, error: 'rate-limited' };
      }
      const event = await newRequest(ctx, b, 'ask-carlos');
      if (!event) return { status: 403, error: 'forbidden' };
      const eventId = event.id;
      let out: Awaited<ReturnType<typeof askForSession>>;
      try {
        out = await askForSession(send, { eventId, sessionId: b.session._id, text: body.text, ...(body.options ? { options: body.options } : {}), policy: b.policy, now: ctx.now });
      } catch {
        // askQuestion throws only when a copy may have gone out and the question could not be kept open.
        console.error('ottis-tools: a session question failed after it may have sent');
        out = { ok: false, code: 'unavailable', mayHaveSent: true };
      }
      if (out.ok) {
        await settleRequest(db, eventId, { kind: 'asked' });
        sendJson(ctx.res, 200, { status: 'asked', question_id: out.questionId, ref: out.ref, request_id: eventId, ...(out.drafted ? { message: DRAFT_MESSAGE } : {}) });
        return { status: 200, eventId, questionId: out.questionId, ...(out.drafted ? { outcome: 'drafted' as const } : {}) };
      }
      await settleRequest(db, eventId, { kind: 'failed', code: out.code });
      if (out.code === 'not-english') {
        fail(ctx.res, 400, 'not-english', 'The question and its options must be in English; nothing was asked.');
        return { status: 400, error: 'not-english', eventId };
      }
      if (out.code === 'unknown-session') {
        httpFail(ctx.res, 'forbidden', 'This session cannot ask Carlos; nothing was asked.');
        return { status: 403, error: 'forbidden', eventId };
      }
      if (out.code === 'rate-limited') {
        answer(ctx.res, await askLimited(db, b.session._id, ctx.now));
        return { status: 429, error: 'rate-limited', eventId };
      }
      if (out.mayHaveSent) {
        sendJson(ctx.res, 202, { status: 'unknown', request_id: eventId, message: 'The question may have reached Carlos, though it could not be kept open; it is not asked again.' });
        return { status: 202, eventId };
      }
      httpFail(ctx.res, 'unavailable', 'Carlos cannot be asked right now; nothing was sent. Try again later.');
      return { status: 503, error: 'unavailable', eventId };
    });
    await audit(ctx.caller, 'ask-carlos', fields, body);
  }

  // --- post and post-file ------------------------------------------------------------------------

  /** Answers a post from the engine's result, in the session's words: what the audit keeps, and whether the post still waits. `drafted`: the engine drafted it (shadow mode). */
  async function answerPost(ctx: RouteContext, sessionId: string, eventId: string, result: ToolResult, drafted: boolean): Promise<Fields & { waiting: boolean }> {
    if (result.is_error) {
      const code = result.content.error;
      const status = TOOL_STATUS[code] ?? 503;
      const error = TOOL_STATUS[code] ? code : 'unavailable';
      let message = POST_ERRORS[error] as string;
      const headers: Record<string, string> = {};
      if (code === 'rate-limited' && result.content.message === ASK_LIMIT_MESSAGE) {
        message = ASK_LIMITED;
        headers['Retry-After'] = String(await askRetryAfter(deps.db(), sessionId, ctx.now));
      } else if (code === 'rate-limited' || code === 'cap-reached') headers['Retry-After'] = String(ENGINE_RETRY_S);
      const reason = code === 'not-allowed' ? NOT_ALLOWED_REASON.exec(result.content.message)?.[1] : undefined;
      if (reason) message = `The rules do not allow this post (${reason}); nothing was sent.`;
      fail(ctx.res, status, error, message, headers);
      return { status, error, eventId, waiting: false };
    }
    const c = result.content;
    const s = drafted && c.status === 'sent' ? 'drafted' : typeof c.status === 'string' ? c.status : 'unknown';
    const questionId = typeof c.question_id === 'string' ? c.question_id : null;
    const body: Record<string, unknown> = { status: s, request_id: eventId };
    if (s === 'held') body.until = typeof c.until === 'string' ? c.until : null;
    if (questionId) body.question_id = questionId;
    if (s === 'unknown') body.message = UNKNOWN_MESSAGE;
    if (s === 'drafted') body.message = DRAFT_MESSAGE;
    const status = s === 'sent' || s === 'drafted' ? 200 : 202;
    sendJson(ctx.res, status, body);
    return { status, eventId, questionId, waiting: WAITING.has(s) };
  }

  /** One post, text or file: counted and created under the session's lock, then decided and done by the engine. `build` makes the engine's input, or null. */
  async function postOne(
    ctx: RouteContext,
    b: { policy: LoadedPolicy; session: SendSession },
    request: 'post' | 'post-file',
    build: (event: KnownEvent) => Promise<Record<string, unknown> | null>,
  ): Promise<Fields & { waiting: boolean }> {
    const db = deps.db();
    const made = await locked(b.session._id, async () => {
      if ((await postCount(db, b.session._id, ctx.now)) >= POSTS_PER_HOUR) return 'limit' as const;
      const event = await newRequest(ctx, b, request);
      if (!event) return null;
      // An ObjectId _id (the driver's), as every action the limits compare (limits.ts).
      await db.collection(ACTIONS).insertOne({ eventId: event.id, toolUseId: POST_ROW, tool: 'send_message', status: 'claimed', at: ctx.now, sessionId: b.session._id, ...shadowStamp(deps.mode) });
      return event;
    });
    if (made === 'limit') {
      answer(ctx.res, await postLimited(db, b.session._id, ctx.now));
      return { status: 429, error: 'rate-limited', waiting: false };
    }
    if (!made) return { status: 403, error: 'forbidden', waiting: false };
    const event = made;
    const input = await build(event);
    if (!input) {
      await db.collection(ACTIONS).updateOne({ eventId: event.id, toolUseId: POST_ROW }, { $set: { status: 'refused', code: 'unavailable' } });
      await settleRequest(db, event.id, { kind: 'failed', code: 'unavailable' });
      httpFail(ctx.res, 'unavailable', 'The file could not be stored; nothing was sent.');
      return { status: 503, error: 'unavailable', eventId: event.id, waiting: false };
    }
    let out: Awaited<ReturnType<typeof postForSession>>;
    try {
      out = await postForSession(send, { event, key: { eventId: event.id, toolUseId: POST_ROW }, input, policy: b.policy, now: ctx.now });
    } catch {
      // Something may have gone out (tools/call.ts tells the model the same): it is never sent again.
      console.error('ottis-tools: a session post failed after it may have sent');
      await settleRequest(db, event.id, { kind: 'failed', code: 'unknown' });
      sendJson(ctx.res, 202, { status: 'unknown', request_id: event.id, message: UNKNOWN_MESSAGE });
      return { status: 202, eventId: event.id, waiting: false };
    }
    const r = out.result;
    const s = r.is_error ? null : r.content.status;
    await settleRequest(db, event.id, r.is_error ? { kind: 'failed', code: r.content.error } : s === 'held' ? { kind: 'held' } : s === 'asked_carlos' ? { kind: 'asked' } : { kind: 'acted' });
    return { ...decided(out.audit), ...(await answerPost(ctx, b.session._id, event.id, r, out.audit?.drafted === true)) };
  }

  async function post(ctx: RouteContext): Promise<void> {
    const raw = ctx.body as { chat_id?: unknown } | null;
    if (!checkPost(ctx.body)) return refuseEarly(ctx, 'post', { status: 400, error: 'invalid-input', message: errorLine(checkPost.errors) }, { targetChatId: chatOrNull(raw?.chat_id) }, ctx.body ?? null);
    const body = ctx.body as { chat_id: string; text: string };
    const b = bound(ctx);
    if ('error' in b) return refuseEarly(ctx, 'post', b, { targetChatId: body.chat_id }, body);
    const target = postTarget(b.dir, body.chat_id);
    if ('error' in target) return refuseEarly(ctx, 'post', target, { targetChatId: body.chat_id }, body);
    const out = await postOne(ctx, b, 'post', async () => ({ chat_id: body.chat_id, text: body.text }));
    await audit(ctx.caller, 'post', { targetChatId: body.chat_id, status: out.status, error: out.error ?? null, eventId: out.eventId ?? null, questionId: out.questionId ?? null, verdict: out.verdict ?? null, ruleId: out.ruleId ?? null, messageIds: out.messageIds ?? [], ...(out.outcome ? { outcome: out.outcome } : {}) }, body);
  }

  async function postFile(ctx: RouteContext): Promise<void> {
    // until its body is read any answer closes the connection; a client refused early may see a reset instead (it should retry after 60 s)
    ctx.res.setHeader('Connection', 'close');
    const q = queryOf(ctx.query, ['chat_id', 'name']);
    const chatId = chatOrNull(q?.chat_id ?? null);
    const name = fileName(q?.name ?? null);
    const asked = { chat_id: q?.chat_id ?? null, name: q?.name ?? null };
    const early = (r: Refused): Promise<void> => refuseEarly(ctx, 'post-file', r, { targetChatId: chatId }, asked);
    if (!q || chatId === null || name === null) {
      return early({ status: 400, error: 'invalid-input', message: 'chat_id (a chat: id) and name (a plain file name) are required, once each, and nothing else.' });
    }
    const b = bound(ctx);
    if ('error' in b) return early(b);
    // Before a byte of the file is read: a chat it may never go to, no budget left, or no room.
    const target = postTarget(b.dir, chatId);
    if ('error' in target) return early(target);
    const db = deps.db();
    if ((await postCount(db, b.session._id, ctx.now)) >= POSTS_PER_HOUR) return early(await postLimited(db, b.session._id, ctx.now));
    const declared = Number(ctx.req.headers['content-length']);
    const incoming = Number.isSafeInteger(declared) && declared >= 0 ? declared : MAX_FILE_BODY;
    const waiting = await waitingUploads(db, b.session._id);
    if (waiting.bytes + incoming > UPLOAD_WAIT_MAX_BYTES) {
      // When the oldest is gone at the latest; past that (a late yes waits for a panel approval), ask again in 10 minutes.
      const freed = waiting.oldest ? Math.ceil((waiting.oldest.getTime() + UPLOAD_KEEP_MS - ctx.now.getTime()) / 1000) : 1;
      return early({
        status: 429,
        error: 'rate-limited',
        message: `This session's files waiting for Carlos hold ${Math.round(waiting.bytes / 2 ** 20)} MiB, and at most ${UPLOAD_WAIT_MAX_BYTES / 2 ** 20} MiB may wait; nothing was sent.`,
        headers: { 'Retry-After': String(freed > 0 ? freed : LATE_RETRY_S) },
      });
    }
    const free = slots.take(b.session._id);
    if (!free) return early({ status: 503, error: 'unavailable', message: 'Other files are being taken now; nothing was sent. Try again shortly.', headers: { 'Retry-After': String(UPLOAD_RETRY_S) } });
    // held until this ends, whether or not the client stays: a post in flight keeps its body in memory, so the slots bound them
    ctx.res.once('close', free);
    try {
      const read = await readCapped(ctx.req, MAX_FILE_BODY);
      ctx.res.off('close', free);
      if (!read.ok) return early({ status: HTTP_ERRORS[read.code].status, error: read.code, message: HTTP_ERRORS[read.code].message });
      ctx.res.removeHeader('Connection');
      const bytes = read.body;
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const input = { chat_id: chatId, name, sha256 };
      const type = bytes.length > 0 ? sniffUpload(bytes) : null;
      if (!type) return refuseEarly(ctx, 'post-file', { status: 415, error: 'unsupported-media-type', message: 'Only PDF, PNG, JPEG, DOCX and XLSX files are sent, as their bytes show; nothing was sent.' }, { targetChatId: chatId }, input);
      if (!nameFits(name, type)) {
        return refuseEarly(ctx, 'post-file', { status: 400, error: 'invalid-input', message: `The name must end as this ${type.kind.toUpperCase()} file's type does (${type.extensions.join(' or ')}); nothing was sent.` }, { targetChatId: chatId }, input);
      }
      let mediaId: string | null = null;
      const out = await postOne(ctx, b, 'post-file', async (event) => {
        try {
          const m = await saveUpload(store(db), { sessionId: b.session._id, eventId: event.id, chatId, bytes, mime: type.mime, name, now: ctx.now });
          mediaId = m.id;
          return { chat_id: chatId, file: { media_id: m.id, name } };
        } catch {
          console.error('ottis-tools: a session file could not be stored');
          return null;
        }
      });
      // A post that will not go (refused, sent, or may have) needs its file no more; one that waits keeps it (the sweep deletes it once it stops waiting); a draft's is kept, up to the drafts' cap (keepDraft).
      if (mediaId !== null && !out.waiting && out.outcome !== 'drafted') await forgetUpload(store(db), mediaId, now());
      await audit(
        ctx.caller,
        'post-file',
        { targetChatId: chatId, mediaId, status: out.status, error: out.error ?? null, eventId: out.eventId ?? null, questionId: out.questionId ?? null, verdict: out.verdict ?? null, ruleId: out.ruleId ?? null, messageIds: out.messageIds ?? [], ...(out.outcome ? { outcome: out.outcome } : {}) },
        input,
      );
    } finally {
      free();
    }
  }

  /** What came of one of this session's posts: its status only, never its text; another's, or none, is 404 (audited). */
  async function postStatus(ctx: RouteContext): Promise<void> {
    const id = ctx.params.requestId ?? '';
    const eventId = IS_EVENT_ID.test(id) ? id : null;
    const row = eventId ? await deps.db().collection(ACTIONS).findOne({ eventId, toolUseId: POST_ROW, sessionId: ctx.caller.sessionId }, { projection: { status: 1 } }) : null;
    if (!row) {
      httpFail(ctx.res, 'not-found');
      return audit(ctx.caller, 'post-status', { status: 404, error: 'not-found', eventId }, { request_id: id }, false);
    }
    // A status poll that is answered is not audited (a session may poll often); only the 404s are.
    const status = POST_STATUS[String(row.status)] ?? 'unknown';
    sendJson(ctx.res, 200, { request_id: eventId, status, ...(status === 'drafted' ? { message: DRAFT_MESSAGE } : {}) });
  }

  // --- inbox -------------------------------------------------------------------------------------

  async function inbox(ctx: RouteContext): Promise<void> {
    const q = queryOf(ctx.query, ['wait']);
    const w = q?.wait ?? null;
    const wait = w !== null && WAIT.test(w) ? Number(w) : ctx.query.has('wait') ? Number.NaN : 0;
    if (!q || !(wait >= 0 && wait <= MAX_WAIT_S)) return fail(ctx.res, 400, 'bad-request', `wait is a whole number of seconds from 0 to ${MAX_WAIT_S}, given once.`);
    let kinds = kindsFor(ctx.caller.scopes);
    const sessionId = ctx.caller.sessionId;
    if (!reads.enter(ctx.caller.id)) return httpFail(ctx.res, 'rate-limited', 'At most 2 inbox reads open per token; wait for one to end.', { 'Retry-After': '1' });
    const gone = new AbortController();
    const onClose = () => gone.abort();
    ctx.req.on('close', onClose);
    ctx.res.on('close', onClose);
    let answered = false;
    try {
      const db = deps.db();
      // Reading the inbox is what marks the session online (facts.ts): relays to it are delivered then, not held.
      await markInboxRead(db, sessionId, ctx.now);
      // The wait is real time (the clock dates what is read and written); so are the token's checks.
      const until = Date.now() + wait * 1000;
      let checked = Date.now();
      let slept = false;
      const need: TokenNeed = { kind: 'session', scope: ['tools:ask-carlos', 'tools:relay'], route: 'session.inbox' };
      for (;;) {
        let page = await unreadPage(db, sessionId, kinds, now());
        // A long poll's token is checked again while it waits, and before it hands out what came
        // while it waited: revoked, expired or rebound, it gets nothing.
        if (Date.now() - checked >= recheckMs || (slept && page.items.length > 0)) {
          const g = await deps.recheck(ctx.req.headers.authorization, need);
          if (!g.ok || g.caller.id !== ctx.caller.id || g.caller.sessionId !== sessionId) {
            if (gone.signal.aborted) return void ctx.res.destroy();
            return sendDenial(ctx.res, g.ok ? { ok: false, reason: 'binding' } : g);
          }
          const allowed = kindsFor(g.caller.scopes);
          if (allowed.join() !== kinds.join()) {
            kinds = allowed;
            page = await unreadPage(db, sessionId, kinds, now());
          }
          checked = Date.now();
          slept = false;
        }
        const left = until - Date.now();
        if (page.items.length > 0 || left <= 0 || gone.signal.aborted || reads.stopping) {
          if (gone.signal.aborted) return void ctx.res.destroy();
          sendJson(ctx.res, 200, { items: page.items, more: page.more });
          answered = true;
          return;
        }
        await reads.sleep(Math.min(pollMs, left, Math.max(1, recheckMs - (Date.now() - checked))), gone.signal);
        slept = true;
      }
    } finally {
      ctx.req.off('close', onClose);
      ctx.res.off('close', onClose);
      reads.leave(ctx.caller.id);
      // once the read answered, this session's held relays go (release.ts), only after a read by a token that reads relay items
      if (answered && !reads.stopping && kinds.includes('relay')) void release.kick(sessionId);
    }
  }

  async function ack(ctx: RouteContext): Promise<void> {
    if (!checkAck(ctx.body)) return fail(ctx.res, 400, 'invalid-input', errorLine(checkAck.errors));
    const ids = (ctx.body as { ids: string[] }).ids;
    const db = deps.db();
    const n = await ackItems(db, ctx.caller.sessionId, kindsFor(ctx.caller.scopes), ids, ctx.now);
    await markInboxRead(db, ctx.caller.sessionId, ctx.now);
    sendJson(ctx.res, 200, { acked: n });
  }

  // --- media -------------------------------------------------------------------------------------

  async function media(ctx: RouteContext): Promise<void> {
    const id = ctx.params.id ?? '';
    const mediaId = isMediaId(id) ? id : null;
    const db = deps.db();
    // The same answer for an id of another shape, of another session's inbox, an upload, or no longer stored.
    const ok = mediaId !== null && (await mediaInInbox(db, ctx.caller.sessionId, mediaId, ctx.now));
    const got = ok && mediaId ? await readMedia(store(db), mediaId, { kind: 'download' }) : null;
    if (!got) {
      httpFail(ctx.res, 'not-found');
      return audit(ctx.caller, 'media', { status: 404, error: 'not-found', mediaId });
    }
    sendBytes(ctx.res, 200, got.bytes, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment', 'X-Content-Type-Options': 'nosniff' });
    await audit(ctx.caller, 'media', { status: 200, mediaId });
  }

  const routes: Route[] = [
    { name: 'session.ask-carlos', method: 'POST', path: 'ask-carlos', kind: 'session', scope: 'tools:ask-carlos', body: 'json', handle: askCarlos },
    { name: 'session.post', method: 'POST', path: 'post', kind: 'session', scope: 'tools:relay', body: 'json', handle: post },
    { name: 'session.post-file', method: 'POST', path: 'post-file', kind: 'session', scope: 'tools:relay', body: 'raw', maxBody: MAX_FILE_BODY, handle: postFile },
    { name: 'session.post-status', method: 'GET', path: 'posts/:requestId', kind: 'session', scope: 'tools:relay', body: 'none', handle: postStatus },
    { name: 'session.inbox', method: 'GET', path: 'inbox', kind: 'session', scope: ['tools:ask-carlos', 'tools:relay'], body: 'none', handle: inbox },
    { name: 'session.inbox-ack', method: 'POST', path: 'inbox/ack', kind: 'session', scope: ['tools:ask-carlos', 'tools:relay'], body: 'json', handle: ack },
    { name: 'session.media', method: 'GET', path: 'media/:id', kind: 'session', scope: 'tools:relay', body: 'none', handle: media },
  ];

  return {
    routes: Object.freeze(routes),
    /** Starts the media store's sweep (old files, uploads no post needs). */
    start(): void {
      sweep.start();
    },
    /** Ends every open inbox read now (they answer at once); before the server drains. */
    stopReads(): void {
      reads.stop();
    },
    /** Stops the sweep and waits for the held relays being released (after the server drained). */
    async stop(): Promise<void> {
      reads.stop();
      await release.idle();
      await sweep.stop();
    },
    /** Open inbox reads (tests). */
    openReads: (): number => reads.count(),
    /** File bodies being read now (tests). */
    uploadsOpen: (): number => slots.count(),
    sweep,
    release,
  };
}
