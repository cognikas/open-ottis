// The OpenWA adapter's interface (docs/phase-2b.md §11): callers pass and get WhatsApp chat ids and stanza message keys
// (rules/gate.js messageKey()); the OpenWA message id never leaves the adapter.
// Sends never throw and are never retried: `sent`; `failed` only when nothing went out; `unknown` when it may have (§5.7);
// `drafted` in shadow mode, where nothing ever goes out (docs/phase-3.md §4).
// Reads return data or throw an OpenWaError. The checks and normalization are shared by client.ts and fake.ts.
import { messageKey } from 'ottis/rules';
import { MSG } from '../defs/index.ts';

/** A chat: a person (@c.us, @lid) or a group (@g.us; old groups are <digits>-<digits>@g.us). */
export const CHAT_ID = /^(?:[0-9]{1,24}@(?:c\.us|lid)|[0-9]{1,24}(?:-[0-9]{1,16})?@g\.us)$/;
/** A person: a sender, a quoted author, a mention. */
export const PERSON_ID = /^[0-9]{1,24}@(?:c\.us|lid)$/;
/** A stanza message key (the tools' MSG pattern). */
export const MESSAGE_KEY = new RegExp(MSG);
/** A MIME type, lower case, no parameters. */
export const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;
/** An OpenWA base URL (config only): an origin, http or https, a host name or IPv4, an optional port. */
export const OPENWA_URL = /^https?:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(?::[0-9]{1,5})?\/?$/;
/** An OpenWA session id (OTTIS_OPENWA_SESSION). */
export const OPENWA_SESSION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** OpenWA's API key: printable ASCII without spaces (safe in a header), 16 to 512 characters. */
export const API_KEY = /^[\x21-\x7e]{16,512}$/;
/** Control and format characters (bidi marks among them): none in a file name sent, stripped from one read. */
const HIDDEN_CHARS = /[\p{Cc}\p{Cf}]/gu;
/** Those, and path characters: none in a file name sent. */
const BAD_NAME_CHAR = /[\p{Cc}\p{Cf}/\\]/u;

/** OpenWA's own limits (SendTextMessageDto, SendMediaMessageDto). */
export const MAX_TEXT = 4096;
export const MAX_CAPTION = 1024;
export const MAX_FILE_NAME = 200;
/** A file sent: as the tools' file posts (MAX_FILE_BODY); base64 keeps it under OpenWA's 25 MB body. */
export const MAX_FILE = 16 * 1024 * 1024;
/** Answers: JSON at most 2 MiB, media at most 16 MiB (streamed with a hard cap). */
export const MAX_JSON = 2 * 1024 * 1024;
export const MAX_MEDIA = 16 * 1024 * 1024;
/** The engine quotes and forwards only within about the last hundred messages of a chat, and history stops there without `deep`. */
export const HISTORY_WINDOW = 100;
export const DEFAULT_MESSAGES = 20;
export const MAX_CHATS = 200;
export const DEFAULT_CHATS = 50;
/** A message body, as rules/gate.js caps it. */
const MAX_BODY = 65536;
const MAX_NAME = 200;
const MAX_RECEIVED_FILE_NAME = 255;
const MAX_MENTIONS = 50;

/** OTTIS_OPENWA_MODE (config.ts). */
export type OpenWaMode = 'fake' | 'shadow' | 'live';

/** Why nothing went out: the input, a refusal (400, 413, 422), an unknown chat or message (404), rate limiting (429), or it could not be asked (no connection or key, 401, 403, 409). */
export type SendFailCode = 'invalid-input' | 'rejected' | 'unknown-chat' | 'unknown-message' | 'rate-limited' | 'unavailable';
export type SendResult = { status: 'sent'; key: string } | { status: 'failed'; code: SendFailCode } | { status: 'unknown' } | { status: 'drafted' };

export const failed = (code: SendFailCode): SendResult => ({ status: 'failed', code });
export const UNKNOWN: SendResult = Object.freeze({ status: 'unknown' });
export const DRAFTED: SendResult = Object.freeze({ status: 'drafted' });

/** A send's non-2xx answer: only the statuses OpenWA uses to say nothing was sent are `failed`; any other (408, 410, 425, a 3xx, a 5xx...) may follow a send, so `unknown`. */
export function sendFailure(status: number, namesMessage: boolean): SendResult {
  switch (status) {
    case 400:
    case 413:
    case 422:
      return failed('rejected');
    case 401:
    case 403:
    case 409:
      return failed('unavailable');
    case 404:
      return failed(namesMessage ? 'unknown-message' : 'unknown-chat');
    case 429:
      return failed('rate-limited');
    default:
      return UNKNOWN;
  }
}

export type ReadErrorCode = 'invalid-input' | 'unknown-chat' | 'unknown-message' | 'out-of-window' | 'unavailable';
const READ_MESSAGES: Readonly<Record<ReadErrorCode, string>> = Object.freeze({
  'invalid-input': 'The chat, key or limit is not valid.',
  'unknown-chat': 'OpenWA does not know that chat.',
  'unknown-message': 'That message is not in the chat, or has no media.',
  'out-of-window': `That message is not among the chat's last ${HISTORY_WINDOW} messages, which is as far back as history reads.`,
  unavailable: 'OpenWA did not answer as expected; nothing was read.',
});

/** A read's failure: a code and a fixed sentence, never a URL, a key or what OpenWA answered. */
export class OpenWaError extends Error {
  readonly code: ReadErrorCode;
  constructor(code: ReadErrorCode) {
    super(READ_MESSAGES[code]);
    this.name = 'OpenWaError';
    this.code = code;
  }
}

export interface QuotedMessage {
  key: string;
  body: string;
  /** The quoted message's author when the id or the answer names one; null for one's own or unknown. */
  author: string | null;
  /** From the OpenWA id: true for Ottis's own message, null when the id does not say. */
  fromMe: boolean | null;
  /** The quoted message's type, lower case; 'chat' when OpenWA names none (as tools/events/raw.ts reads a quote). */
  type: string;
}

export interface WaMessage {
  key: string;
  chat: string;
  sender: string | null;
  fromMe: boolean;
  type: string;
  /** Text, or an image's caption; '' for other media (an engine may put the media data there). */
  body: string;
  /** Unix seconds. */
  timestamp: number | null;
  quoted: QuotedMessage | null;
  mentions: string[];
  isForwarded: boolean;
  hasMedia: boolean;
  /** The media's declared type and file name, when OpenWA gives them (so a file send can be matched). */
  mime: string | null;
  filename: string | null;
}

export interface WaChat {
  chat: string;
  name: string;
  isGroup: boolean;
  unreadCount: number;
  timestamp: number | null;
}

/** Downloaded media: the bytes and the declared type, never opened or parsed. */
export interface WaMedia {
  bytes: Buffer;
  mime: string;
}

/** A file to send: its bytes and its (sniffed) type. */
export interface OutgoingFile {
  bytes: Uint8Array;
  mime: string;
}

export interface OpenWa {
  sendText(chat: string, text: string, opts?: { quoteKey?: string }): Promise<SendResult>;
  sendFile(chat: string, file: OutgoingFile, opts?: { name?: string; caption?: string }): Promise<SendResult>;
  /** Forwards message `key` of chat `from` to chat `to`. */
  forward(opts: { from: string; to: string; key: string }): Promise<SendResult>;
  /** Oldest first: the last `limit` messages, or the `limit` before `beforeKey` (within the last 100). */
  messages(chat: string, opts?: { limit?: number; beforeKey?: string }): Promise<WaMessage[]>;
  chats(opts?: { limit?: number }): Promise<WaChat[]>;
  downloadMedia(chat: string, messageKey: string): Promise<WaMedia>;
  /** True when OpenWA (or the fake) answers and its session is ready. */
  health(): Promise<boolean>;
}

// --- Checks before anything is sent ---------------------------------------------------------------

const isChat = (v: unknown): v is string => typeof v === 'string' && CHAT_ID.test(v);
const isKey = (v: unknown): v is string => typeof v === 'string' && MESSAGE_KEY.test(v);

export function checkText(chat: unknown, text: unknown, quoteKey: unknown): SendFailCode | null {
  if (!isChat(chat) || typeof text !== 'string' || text.trim() === '' || text.length > MAX_TEXT) return 'invalid-input';
  if (quoteKey !== undefined && !isKey(quoteKey)) return 'invalid-input';
  return null;
}

export function checkFile(chat: unknown, file: unknown, name: unknown, caption: unknown): SendFailCode | null {
  if (!isChat(chat) || file === null || typeof file !== 'object') return 'invalid-input';
  const { bytes, mime } = file as Partial<OutgoingFile>;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_FILE) return 'invalid-input';
  if (typeof mime !== 'string' || !MIME.test(mime)) return 'invalid-input';
  if (name !== undefined && (typeof name !== 'string' || name.trim() === '' || name.length > MAX_FILE_NAME || BAD_NAME_CHAR.test(name) || name === '.' || name === '..')) return 'invalid-input';
  if (caption !== undefined && (typeof caption !== 'string' || caption.length > MAX_CAPTION)) return 'invalid-input';
  return null;
}

export function checkForward(opts: unknown): SendFailCode | null {
  const o = asRecord(opts);
  return o && isChat(o.from) && isChat(o.to) && isKey(o.key) ? null : 'invalid-input';
}

/** The read options, checked: an integer limit within bounds, a valid key. */
export function readLimit(limit: unknown, fallback: number, max: number): number {
  if (limit === undefined) return fallback;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > max) throw new OpenWaError('invalid-input');
  return limit;
}

export function checkChatRead(chat: unknown, key?: unknown): void {
  if (!isChat(chat) || (key !== undefined && !isKey(key))) throw new OpenWaError('invalid-input');
}

// --- What OpenWA answers, normalized --------------------------------------------------------------

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** The stanza key of an OpenWA message id, or null when it has none of the right shape. */
export function keyOf(id: unknown): string | null {
  const key = messageKey(id);
  return key !== null && MESSAGE_KEY.test(key) ? key : null;
}

/** "<fromMe>_<chat>_<KEY>[_<participant>]" (whatsapp-web.js); other shapes say nothing. */
function idParts(id: string): { fromMe: boolean | null; remote: string | null; participant: string | null } {
  const parts = id.split('_');
  if (parts.length < 3 || (parts[0] !== 'true' && parts[0] !== 'false')) return { fromMe: null, remote: null, participant: null };
  return { fromMe: parts[0] === 'true', remote: parts[1] ?? null, participant: parts[3] ?? null };
}

const person = (v: unknown): string | null => (typeof v === 'string' && PERSON_ID.test(v) ? v : null);
const seconds = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v > 1e11 ? v / 1000 : v) : null);
const TEXT_TYPES = new Set(['text', 'chat']);
const MEDIA_TYPES = new Set(['image', 'video', 'audio', 'voice', 'ptt', 'document', 'sticker']);

/** A MIME type as declared (parameters dropped, lower case), or null when it is not one. */
export function mimeOf(v: unknown): string | null {
  const t = typeof v === 'string' ? (v.split(';', 1)[0] ?? '').trim().toLowerCase() : '';
  return MIME.test(t) ? t : null;
}

/** A received file name without hidden characters (it reaches the model and approval screens), capped; null when none is left. */
function fileNameOf(v: unknown): string | null {
  const name = typeof v === 'string' ? v.replace(HIDDEN_CHARS, '').slice(0, MAX_RECEIVED_FILE_NAME) : '';
  return name.trim() === '' ? null : name;
}

function quotedOf(v: unknown): QuotedMessage | null {
  const q = asRecord(v);
  if (!q || typeof q.id !== 'string') return null;
  const key = keyOf(q.id);
  if (!key) return null;
  const parts = idParts(q.id);
  const author = person(q.author) ?? person(parts.participant) ?? (parts.fromMe === false ? person(parts.remote) : null);
  const type = typeof q.type === 'string' ? q.type.toLowerCase().slice(0, 40) : 'chat';
  return { key, body: typeof q.body === 'string' ? q.body.slice(0, MAX_BODY) : '', author, fromMe: parts.fromMe, type };
}

/** One message of OpenWA's chat history in the adapter's shape, or null when it has no usable key. `chat` is the chat that was read. */
export function normalizeMessage(raw: unknown, chat: string): WaMessage | null {
  const m = asRecord(raw);
  if (!m) return null;
  const key = keyOf(m.id);
  if (!key) return null;
  const type = (typeof m.type === 'string' ? m.type.toLowerCase() : '').slice(0, 40) || 'unknown';
  // As rules/gate.js: text, or an image's caption; other media bodies are never read as text.
  const body = typeof m.body === 'string' && (TEXT_TYPES.has(type) || type === 'image') ? m.body.slice(0, MAX_BODY) : '';
  // the list rules/gate.js and tools/events/raw.ts read: mentionedJidList, else mentionedIds; people only
  const mentionList = Array.isArray(m.mentionedJidList) ? m.mentionedJidList : m.mentionedIds;
  const mentions = Array.isArray(mentionList) ? mentionList.map(person).filter((p): p is string => p !== null).slice(0, MAX_MENTIONS) : [];
  const media = asRecord(m.media);
  return {
    key,
    chat,
    sender: person(m.author) ?? person(m.from),
    fromMe: m.fromMe === true,
    type,
    body,
    timestamp: seconds(m.timestamp),
    quoted: quotedOf(m.quotedMessage),
    mentions,
    // Any truthy isForwarded counts.
    isForwarded: Boolean(m.isForwarded),
    hasMedia: media !== null || m.hasMedia === true || MEDIA_TYPES.has(type),
    mime: mimeOf(media?.mimetype),
    filename: fileNameOf(media?.filename),
  };
}

/** One chat of OpenWA's list (ChatSummaryDto), or null for anything but a person or a group. */
export function normalizeChat(raw: unknown): WaChat | null {
  const c = asRecord(raw);
  if (!c || !isChat(c.id)) return null;
  const unread = typeof c.unreadCount === 'number' && Number.isInteger(c.unreadCount) && c.unreadCount >= 0 ? c.unreadCount : 0;
  return { chat: c.id, name: typeof c.name === 'string' ? c.name.slice(0, MAX_NAME) : '', isGroup: c.id.endsWith('@g.us'), unreadCount: unread, timestamp: seconds(c.timestamp) };
}

/** The history answer (oldest first) cut to what was asked. A `beforeKey` missing from a full window is `out-of-window`; from a shorter answer, `unknown-message`. */
export function pickMessages(history: unknown[], chat: string, limit: number, beforeKey: string | undefined): WaMessage[] {
  let list = history.map((m) => normalizeMessage(m, chat)).filter((m): m is WaMessage => m !== null);
  if (beforeKey !== undefined) {
    const at = list.findIndex((m) => m.key === beforeKey);
    if (at < 0) throw new OpenWaError(history.length >= HISTORY_WINDOW ? 'out-of-window' : 'unknown-message');
    list = list.slice(0, at);
  }
  return list.slice(-limit);
}

/** An OpenWA message id the adapter will put in a path or a send; it is data: one plain segment, never a dot segment. */
const OPENWA_ID = /^[A-Za-z0-9@._-]{12,256}$/;

/** The raw history entry whose key is `key`, with its OpenWA id exactly as OpenWA gave it, or null. */
export function findByKey(history: unknown[], key: string): (Record<string, unknown> & { id: string }) | null {
  for (const raw of history) {
    const m = asRecord(raw);
    if (m && typeof m.id === 'string' && OPENWA_ID.test(m.id) && keyOf(m.id) === key) return m as Record<string, unknown> & { id: string };
  }
  return null;
}

/** The declared type of downloaded media: the answer's, unless it says only octet-stream; else the message's. */
export function mediaType(header: unknown, declared: unknown): string {
  const fromHeader = mimeOf(header);
  if (fromHeader && fromHeader !== 'application/octet-stream') return fromHeader;
  return mimeOf(asRecord(declared)?.mimetype) ?? 'application/octet-stream';
}

/** Images go as images (send-image), everything else as a document. */
export const SEND_AS_IMAGE: ReadonlySet<string> = new Set(['image/jpeg', 'image/png']);
