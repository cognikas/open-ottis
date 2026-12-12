// The fake WhatsApp (docs/phase-2b.md §11): one state, used in process (createFakeOpenWa) and behind HTTP (fake-server.ts).
// Fake chats and ids only. It records every send and refuses a send to an unknown chat or a quoted or forwarded message it lacks.
// On request (failNext) the next send fails before sending, or delivers and reports unknown, or delivers and answers late.
// Messages are stored in OpenWA's history shape; refusals map to the HTTP status OpenWA would answer (refusalStatus).
import {
  checkChatRead,
  checkFile,
  checkForward,
  checkText,
  DEFAULT_CHATS,
  DEFAULT_MESSAGES,
  failed,
  findByKey,
  HISTORY_WINDOW,
  keyOf,
  MAX_CHATS,
  mediaType,
  normalizeChat,
  normalizeMessage,
  OpenWaError,
  pickMessages,
  readLimit,
  SEND_AS_IMAGE,
  sendFailure,
  UNKNOWN,
} from './types.ts';
import type { OpenWa, SendResult, WaMedia } from './types.ts';

/** What only the fake puts in GET /api/health: the adapter refuses fake mode until it sees it. */
export const FAKE_MARKER = 'ottis-openwa-fake/1';
/** The fake's API key: not a secret; the real key is never read in fake mode. */
export const FAKE_API_KEY = 'ottis-fake-openwa-api-key';
/** Ottis's own id in the fake (the test fixtures' settings). */
export const FAKE_SELF = '000000000000010@lid';

const MAX_KEPT_MESSAGES = 500;
export const MAX_KEPT_SENDS = 1000;

/** The next send: fails before sending; or delivers, then reports unknown; or delivers and answers after `ms`. */
export type FakeFailure =
  | { mode: 'before' }
  /** Behind HTTP: a 500 (error), a dropped connection (drop) or a 201 with broken JSON (garbage). */
  | { mode: 'after'; as?: 'error' | 'drop' | 'garbage' }
  | { mode: 'delay'; ms: number };

export interface FakeSend {
  op: 'text' | 'image' | 'document' | 'forward';
  chat: string;
  /** The key of the message delivered; null when nothing went out. */
  key: string | null;
  text?: string;
  quotedKey?: string;
  fromChat?: string;
  forwardedKey?: string;
  mime?: string;
  name?: string;
  caption?: string;
  size?: number;
  /** send-text's linkPreview, as received (the adapter always sends false). */
  linkPreview?: boolean;
  /** What the fake meant to report: sent, failed (nothing went out) or unknown (it went out). */
  outcome: 'sent' | 'failed' | 'unknown';
}

/** OpenWA's history entry (ChatHistoryMessageDto), as the fake keeps it. */
export type RawMessage = Record<string, unknown> & { id: string; chatId: string };

interface FakeChat {
  id: string;
  name: string;
  unreadCount: number;
  messages: RawMessage[];
}

/** A send as OpenWA receives it: OpenWA ids, not keys. */
export interface DeliverInput {
  op: FakeSend['op'];
  chat: string;
  text?: string;
  quotedId?: string;
  fromChat?: string;
  messageId?: string;
  bytes?: Uint8Array;
  mime?: string;
  name?: string;
  caption?: string;
  linkPreview?: boolean;
}

export interface Delivery {
  outcome: FakeSend['outcome'];
  failure: FakeFailure | null;
  message: RawMessage | null;
  /** Why nothing went out: not ready (the plan, or the fake down), the chat, or the referenced message. */
  refused: 'not-ready' | 'chat' | 'message' | null;
}

/** The status OpenWA answers a refused send with: 409 when the session is not connected; 404 for an unknown chat or message, except a forward's recipient (400). */
export function refusalStatus(d: Delivery, op: FakeSend['op']): number {
  if (d.refused === 'not-ready') return 409;
  if (d.refused === 'chat' && op === 'forward') return 400;
  return 404;
}

export interface IncomingInput {
  body?: string;
  type?: string;
  /** The person who wrote it (a group's author; a direct chat's other side by default). */
  from?: string;
  fromMe?: boolean;
  quoteKey?: string;
  mentions?: string[];
  media?: { bytes: Uint8Array; mime: string; filename?: string };
  isForwarded?: boolean;
  timestamp?: number;
}

export type FakeWhatsApp = ReturnType<typeof createFakeWhatsApp>;

export function createFakeWhatsApp(opts: { now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  const chats = new Map<string, FakeChat>();
  const media = new Map<string, { bytes: Buffer; mime: string }>();
  const sends: FakeSend[] = [];
  const failures: FakeFailure[] = [];
  let counter = 0;
  // historyDown: only get_history's reads fail; sends and the adapter's window reads still work.
  const state = { healthy: true, marker: true, historyDown: false };

  // 16 hex characters, 'FA' first: a key of the right shape that no real message has.
  const nextKey = () => `FA${(++counter).toString(16).toUpperCase().padStart(14, '0')}`;
  const isGroup = (chat: string) => chat.endsWith('@g.us');
  const chatOf = (id: string): FakeChat => {
    let c = chats.get(id);
    if (!c) {
      c = { id, name: '', unreadCount: 0, messages: [] };
      chats.set(id, c);
    }
    return c;
  };
  const keep = <T>(list: T[], max: number) => list.splice(0, Math.max(0, list.length - max));
  /** The key of an id the fake made: always there. */
  const keyOfOwn = (id: string): string => keyOf(id) ?? '';

  function store(chat: string, input: IncomingInput & { fromMe: boolean }): RawMessage {
    const key = nextKey();
    const group = isGroup(chat);
    const sender = input.fromMe ? FAKE_SELF : (input.from ?? (group ? null : chat));
    const id = `${input.fromMe}_${chat}_${key}${group && sender ? `_${sender}` : ''}`;
    const c = chatOf(chat);
    const quoted = input.quoteKey !== undefined ? findByKey(c.messages, input.quoteKey) : null;
    const msg: RawMessage = {
      id,
      chatId: chat,
      from: group && !input.fromMe ? chat : (sender ?? chat),
      to: input.fromMe ? chat : FAKE_SELF,
      body: input.body ?? '',
      type: input.type ?? (input.media ? (input.media.mime.startsWith('image/') ? 'image' : 'document') : 'text'),
      timestamp: input.timestamp ?? Math.floor(now() / 1000),
      fromMe: input.fromMe,
      isGroup: group,
      kind: group ? 'group' : 'individual',
      ...(group && sender ? { author: sender } : {}),
      ...(input.mentions?.length ? { mentionedIds: [...input.mentions] } : {}),
      ...(quoted ? { quotedMessage: { id: quoted.id, body: typeof quoted.body === 'string' ? quoted.body : '' } } : {}),
      ...(input.media ? { media: { mimetype: input.media.mime, ...(input.media.filename ? { filename: input.media.filename } : {}) } } : {}),
      ...(input.isForwarded ? { isForwarded: true } : {}),
    };
    if (input.media) media.set(id, { bytes: Buffer.from(input.media.bytes), mime: input.media.mime });
    c.messages.push(msg);
    for (const old of keep(c.messages, MAX_KEPT_MESSAGES)) media.delete(old.id);
    if (!input.fromMe) c.unreadCount += 1;
    return msg;
  }

  /** A message by its OpenWA id, exactly, within the engine's window. */
  function byId(chat: string, id: string): RawMessage | null {
    const m = chats.get(chat)?.messages.slice(-HISTORY_WINDOW).find((x) => x.id === id);
    return m ? structuredClone(m) : null;
  }

  function mediaOf(chat: string, id: string): { bytes: Buffer; mime: string } | null {
    const m = chats.get(chat)?.messages.find((x) => x.id === id);
    const file = m ? media.get(id) : undefined;
    return file ? { bytes: Buffer.from(file.bytes), mime: file.mime } : null;
  }

  return {
    state,
    /** Every send, in order (delivered or not). */
    sends,
    /** Adds a chat (or names one). */
    addChat(id: string, name = ''): void {
      chatOf(id).name = name;
    },
    /** A message arriving in `chat` (added if new); its key. */
    receive(chat: string, input: IncomingInput = {}): string {
      return keyOfOwn(store(chat, { ...input, fromMe: input.fromMe ?? false }).id);
    },
    /** Plans the next send's failure. Plans are used in order, one per send that gets to them. */
    failNext(f: FakeFailure): void {
      failures.push(f);
    },
    /** The last `limit` messages of a chat, oldest first; null for a chat the fake does not have. */
    history(chat: string, limit: number): RawMessage[] | null {
      const c = chats.get(chat);
      return c ? c.messages.slice(-Math.min(limit, HISTORY_WINDOW)).map((m) => structuredClone(m)) : null;
    },
    /** OpenWA's chat list (ChatSummaryDto), most recent first. */
    chatList(limit: number): Record<string, unknown>[] {
      const last = (c: FakeChat) => (c.messages.at(-1)?.timestamp as number | undefined) ?? 0;
      return [...chats.values()]
        .sort((a, b) => last(b) - last(a))
        .slice(0, limit)
        .map((c) => ({ id: c.id, name: c.name, isGroup: isGroup(c.id), kind: isGroup(c.id) ? 'group' : 'individual', unreadCount: c.unreadCount, timestamp: last(c), archived: false, pinned: false, muted: false }));
    },
    mediaOf,
    /**
     * One send, as OpenWA would carry it out: not ready (down, or the plan says before), then the
     * recipient, then the referenced message (by its exact OpenWA id), then delivery.
     */
    deliver(input: DeliverInput): Delivery {
      const detail = {
        ...(input.text !== undefined ? { text: input.text } : {}),
        ...(input.mime !== undefined ? { mime: input.mime, size: input.bytes?.byteLength ?? 0 } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.caption !== undefined ? { caption: input.caption } : {}),
        ...(input.fromChat !== undefined ? { fromChat: input.fromChat } : {}),
        ...(input.linkPreview !== undefined ? { linkPreview: input.linkPreview } : {}),
      };
      const record = (key: string | null, outcome: FakeSend['outcome'], more: Partial<FakeSend> = {}) => {
        sends.push({ op: input.op, chat: input.chat, key, ...detail, ...more, outcome });
        keep(sends, MAX_KEPT_SENDS);
      };
      const refuse = (refused: Delivery['refused'], failure: FakeFailure | null = null): Delivery => {
        record(null, 'failed');
        return { outcome: 'failed', failure, message: null, refused };
      };
      if (!state.healthy) return refuse('not-ready');
      const failure = failures.shift() ?? null;
      if (failure?.mode === 'before') return refuse('not-ready', failure);
      if (!chats.has(input.chat)) return refuse('chat', failure);
      const quoted = input.quotedId !== undefined ? byId(input.chat, input.quotedId) : null;
      const original = input.op === 'forward' && input.fromChat !== undefined && input.messageId !== undefined ? byId(input.fromChat, input.messageId) : null;
      if ((input.quotedId !== undefined && !quoted) || (input.op === 'forward' && !original)) return refuse('message', failure);
      const file = original ? mediaOf(input.fromChat ?? '', original.id) : null;
      const originalMedia = original?.media as { mimetype?: string; filename?: string } | undefined;
      const message = store(input.chat, {
        fromMe: true,
        body: original ? (typeof original.body === 'string' ? original.body : '') : (input.text ?? input.caption ?? ''),
        ...(original ? { type: String(original.type), isForwarded: true } : {}),
        ...(quoted ? { quoteKey: keyOfOwn(quoted.id) } : {}),
        ...(input.bytes && input.mime ? { media: { bytes: input.bytes, mime: input.mime, ...(input.name ? { filename: input.name } : {}) } } : {}),
        ...(file ? { media: { bytes: file.bytes, mime: file.mime, ...(originalMedia?.filename ? { filename: originalMedia.filename } : {}) } } : {}),
      });
      const outcome = failure?.mode === 'after' ? 'unknown' : 'sent';
      record(keyOfOwn(message.id), outcome, {
        ...(quoted ? { quotedKey: keyOfOwn(quoted.id) } : {}),
        ...(original ? { forwardedKey: keyOfOwn(original.id) } : {}),
      });
      return { outcome, failure, message, refused: null };
    },
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A delivery as the adapter reports it: a refusal read as its HTTP status would be. */
function result(d: Delivery, op: FakeSend['op'], namesMessage: boolean): Promise<SendResult> | SendResult {
  if (d.outcome === 'failed') return sendFailure(refusalStatus(d, op), namesMessage);
  if (d.outcome === 'unknown' || !d.message) return UNKNOWN;
  const sent: SendResult = { status: 'sent', key: keyOf(d.message.id) ?? '' };
  return d.failure?.mode === 'delay' ? sleep(d.failure.ms).then(() => sent) : sent;
}

/** The fake in process: the adapter's interface over the fake's state, with the adapter's checks and steps. */
export function createFakeOpenWa(wa: FakeWhatsApp = createFakeWhatsApp()): OpenWa {
  /** A history read, as the adapter's: unavailable when down, unknown-chat for a chat the fake does not have. */
  const history = (chat: string) => {
    if (!wa.state.healthy) throw new OpenWaError('unavailable');
    const h = wa.history(chat, HISTORY_WINDOW);
    if (!h) throw new OpenWaError('unknown-chat');
    return h;
  };
  /** A key's OpenWA id for a send, as client.ts finds it. */
  const idForSend = (chat: string, key: string): string | SendResult => {
    try {
      return findByKey(history(chat), key)?.id ?? failed('unknown-message');
    } catch (err) {
      return failed(err instanceof OpenWaError && err.code === 'unknown-chat' ? 'unknown-chat' : 'unavailable');
    }
  };
  return {
    async sendText(chat, text, opts = {}) {
      const bad = checkText(chat, text, opts.quoteKey);
      if (bad) return failed(bad);
      let quotedId: string | undefined;
      if (opts.quoteKey !== undefined) {
        const id = idForSend(chat, opts.quoteKey);
        if (typeof id !== 'string') return id;
        quotedId = id;
      }
      return result(wa.deliver({ op: 'text', chat, text, linkPreview: false, ...(quotedId !== undefined ? { quotedId } : {}) }), 'text', quotedId !== undefined);
    },
    async sendFile(chat, file, opts = {}) {
      const bad = checkFile(chat, file, opts.name, opts.caption);
      if (bad) return failed(bad);
      const op = SEND_AS_IMAGE.has(file.mime) ? 'image' : 'document';
      return result(wa.deliver({ op, chat, bytes: file.bytes, mime: file.mime, ...(op === 'image' ? {} : { name: opts.name ?? 'file' }), ...(opts.caption ? { caption: opts.caption } : {}) }), op, false);
    },
    async forward(opts) {
      const bad = checkForward(opts);
      if (bad) return failed(bad);
      const id = idForSend(opts.from, opts.key);
      if (typeof id !== 'string') return id;
      return result(wa.deliver({ op: 'forward', chat: opts.to, fromChat: opts.from, messageId: id }), 'forward', true);
    },
    async messages(chat, opts = {}) {
      checkChatRead(chat, opts.beforeKey);
      const limit = readLimit(opts.limit, DEFAULT_MESSAGES, HISTORY_WINDOW);
      // The same reads fail as behind HTTP: the latest messages (not the full window a before_id page reads).
      if (wa.state.historyDown && opts.beforeKey === undefined && limit < HISTORY_WINDOW) throw new OpenWaError('unavailable');
      const h = history(chat);
      return pickMessages(opts.beforeKey !== undefined ? h : h.slice(-limit), chat, limit, opts.beforeKey);
    },
    async chats(opts = {}) {
      const limit = readLimit(opts.limit, DEFAULT_CHATS, MAX_CHATS);
      if (!wa.state.healthy) throw new OpenWaError('unavailable');
      return wa
        .chatList(limit)
        .map(normalizeChat)
        .filter((c) => c !== null);
    },
    async downloadMedia(chat, key): Promise<WaMedia> {
      checkChatRead(chat, key);
      const m = findByKey(history(chat), key);
      if (!m || !normalizeMessage(m, chat)?.hasMedia) throw new OpenWaError('unknown-message');
      const file = wa.mediaOf(chat, m.id);
      if (!file) throw new OpenWaError('unknown-message');
      return { bytes: file.bytes, mime: mediaType(file.mime, m.media) };
    },
    async health() {
      return wa.state.healthy;
    },
  };
}
