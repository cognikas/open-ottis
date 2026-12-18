// The real OpenWA adapter (docs/phase-2b.md §11): OpenWA 0.23.7's HTTP API, one request per step, never a retry.
// The base URL comes from config only and every path segment is checked and encoded here, so no URL comes from data (§13).
// The API key is read on every call, sent as X-API-Key, and never logged or put in an error; health gets no key.
// A send is `failed` only when nothing went out (no connection, a key not in the chat, or a 4xx that says nothing was sent: sendFailure,
// types.ts); otherwise `unknown`. One connection per request (no keep-alive), so a stale socket never becomes a resend.
// Fake mode (requireFakeMarker): every call is refused until GET /api/health has carried the fake's marker.
// Shadow and live (refuseFakeMarker): every keyed call is refused until it has answered without the marker.
// Shadow mode (sendsOff): every send is `failed` (unavailable) before any request, and no request but a GET ever leaves.
import { request as httpRequest } from 'node:http';
import type { ClientRequest, IncomingHttpHeaders, IncomingMessage, RequestOptions } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { FAKE_MARKER } from './fake.ts';
import {
  asRecord,
  checkChatRead,
  checkFile,
  checkForward,
  checkText,
  DEFAULT_CHATS,
  DEFAULT_MESSAGES,
  failed,
  findByKey,
  HISTORY_WINDOW,
  API_KEY,
  keyOf,
  MAX_CHATS,
  MAX_JSON,
  MAX_MEDIA,
  mediaType,
  normalizeChat,
  normalizeMessage,
  OPENWA_SESSION,
  OPENWA_URL,
  OpenWaError,
  pickMessages,
  readLimit,
  SEND_AS_IMAGE,
  sendFailure,
  UNKNOWN,
} from './types.ts';
import type { OpenWa, SendResult, WaMedia } from './types.ts';

/** Sends 30 s, reads 15 s, health 5 s (the whole check). */
export const TIMEOUTS = Object.freeze({ send: 30_000, read: 15_000, health: 5_000 });
/** The header named by the API's security scheme (X-API-Key). */
export const API_KEY_HEADER = 'x-api-key';

export interface ClientOptions {
  /** From config only: http(s)://host[:port]. */
  baseUrl: string;
  /** The OpenWA session (OTTIS_OPENWA_SESSION). */
  session: string;
  /** The API key, read on every call. */
  apiKey: () => string;
  /** Fake mode: refuse everything until /api/health has shown the fake's marker. */
  requireFakeMarker: boolean;
  /** Shadow and live: refuse every keyed call until /api/health has answered without the fake's marker. */
  refuseFakeMarker?: boolean;
  /** Shadow mode: sends make no request and answer failed (unavailable). */
  sendsOff?: boolean;
  /** Tests shorten these. */
  timeouts?: Partial<typeof TIMEOUTS>;
}

/** What one request came to. */
type Exchange =
  | { kind: 'answer'; status: number; headers: IncomingHttpHeaders; body: Buffer }
  /** Nothing reached OpenWA: no connection was made (or no key to send). */
  | { kind: 'not-sent' }
  /** It may have: a timeout, a broken connection or answer, an answer over its cap. */
  | { kind: 'lost' };

interface Ask {
  method: 'GET' | 'POST';
  /** The path after /api, every variable segment already encoded. */
  path: string;
  query?: Record<string, string>;
  json?: unknown;
  key: boolean;
  timeoutMs: number;
  maxBody: number;
  accept?: string;
}

const seg = encodeURIComponent;
const ok2xx = (status: number) => status >= 200 && status < 300;

/** One request: one connection, a deadline over the whole exchange, the answer's body read only for a 2xx and capped. */
function exchange(url: URL, method: string, headers: Record<string, string>, body: Buffer | null, timeoutMs: number, maxBody: number): Promise<Exchange> {
  return new Promise((resolve) => {
    let settled = false;
    let connected = false;
    const finish = (r: Exchange) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(r);
    };
    // Before the connection is up nothing can have reached OpenWA; after, the request may have.
    const broken = () => finish(connected ? { kind: 'lost' } : { kind: 'not-sent' });
    const options: RequestOptions = { method, headers, agent: false };
    const req = startRequest(url, options, (res) => {
      const status = res.statusCode ?? 0;
      if (!ok2xx(status)) return finish({ kind: 'answer', status, headers: res.headers, body: Buffer.alloc(0) });
      const declared = res.headers['content-length'];
      if (declared !== undefined && (!/^[0-9]{1,12}$/.test(declared) || Number(declared) > maxBody)) return finish({ kind: 'lost' });
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBody) finish({ kind: 'lost' });
        else chunks.push(chunk);
      });
      res.on('end', () => finish({ kind: 'answer', status, headers: res.headers, body: Buffer.concat(chunks, size) }));
      res.on('error', () => finish({ kind: 'lost' }));
      res.on('close', () => finish({ kind: 'lost' }));
    });
    const timer = setTimeout(broken, timeoutMs);
    if (!req) return finish({ kind: 'not-sent' });
    req.on('socket', (socket) => {
      // A fresh socket each time (agent: false). TLS bytes before secureConnect carry no request.
      if (url.protocol === 'https:') socket.once('secureConnect', () => (connected = true));
      else if (!socket.connecting) connected = true;
      else socket.once('connect', () => (connected = true));
    });
    req.on('error', broken);
    req.end(body ?? undefined);
  });
}

/** The request, or null when Node refuses to build it (it then never left). */
function startRequest(url: URL, options: RequestOptions, onResponse: (res: IncomingMessage) => void): ClientRequest | null {
  try {
    return (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, options, onResponse);
  } catch {
    return null;
  }
}

/** A send's last guard: an unexpected throw cannot say whether anything went out, so it is `unknown`. */
async function neverThrows(send: () => Promise<SendResult>): Promise<SendResult> {
  try {
    return await send();
  } catch {
    return UNKNOWN;
  }
}

/** Strict UTF-8 JSON, or undefined. */
function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as unknown;
  } catch {
    return undefined;
  }
}

export function createOpenWaClient(opts: ClientOptions): OpenWa {
  if (!OPENWA_URL.test(opts.baseUrl)) throw new TypeError('openwa: the base URL must be an origin (http(s)://host[:port])');
  if (!OPENWA_SESSION.test(opts.session)) throw new TypeError('openwa: the session id is not valid');
  const origin = new URL(opts.baseUrl).origin;
  const sessionPath = `/sessions/${seg(opts.session)}`;
  const t = { ...TIMEOUTS, ...opts.timeouts };
  const sendsOff = opts.sendsOff === true;
  const refuseMarker = opts.refuseFakeMarker === true;
  /** A health answer that lets keyed calls go: ok, with the marker in fake mode, without it in shadow and live. */
  const fits = (h: { ok: boolean; fake: boolean }): boolean => h.ok && (opts.requireFakeMarker ? h.fake : !(refuseMarker && h.fake));
  let cleared = !opts.requireFakeMarker && !refuseMarker;
  let markerCheck: Promise<boolean> | null = null;

  function readKey(): string | null {
    try {
      const key = opts.apiKey();
      return typeof key === 'string' && API_KEY.test(key) ? key : null;
    } catch {
      return null;
    }
  }

  async function call(a: Ask): Promise<Exchange> {
    const url = new URL(`${origin}/api${a.path}`);
    for (const [k, v] of Object.entries(a.query ?? {})) url.searchParams.set(k, v);
    // Every variable part was encoded into one segment, so this cannot change; a last guard all the same.
    if (url.origin !== origin) return { kind: 'not-sent' };
    if (sendsOff && a.method !== 'GET') return { kind: 'not-sent' };
    const headers: Record<string, string> = { accept: a.accept ?? 'application/json' };
    if (a.key) {
      const key = readKey();
      if (key === null) return { kind: 'not-sent' };
      headers[API_KEY_HEADER] = key;
    }
    let body: Buffer | null = null;
    if (a.json !== undefined) {
      body = Buffer.from(JSON.stringify(a.json), 'utf8');
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(body.length);
    }
    return exchange(url, a.method, headers, body, a.timeoutMs, a.maxBody);
  }

  /** GET /api/health, without the key: whether it says ok, and whether it is the fake. */
  async function healthAnswer(timeoutMs: number): Promise<{ ok: boolean; fake: boolean }> {
    const r = await call({ method: 'GET', path: '/health', key: false, timeoutMs, maxBody: 64 * 1024 });
    const v = r.kind === 'answer' && ok2xx(r.status) ? asRecord(parseJson(r.body)) : null;
    return { ok: v?.status === 'ok', fake: v?.ottisFake === FAKE_MARKER };
  }

  /** Has a health answer that fits been seen? If not, ask once (callers share the check). */
  function ready(): Promise<boolean> {
    if (cleared) return Promise.resolve(true);
    markerCheck ??= healthAnswer(t.health)
      .then((h) => {
        if (fits(h)) cleared = true;
        return cleared;
      })
      .finally(() => {
        markerCheck = null;
      });
    return markerCheck;
  }

  async function send(path: string, payload: Record<string, unknown>, namesMessage: boolean): Promise<SendResult> {
    const r = await call({ method: 'POST', path: `${sessionPath}/messages/${path}`, json: payload, key: true, timeoutMs: t.send, maxBody: MAX_JSON });
    if (r.kind === 'not-sent') return failed('unavailable');
    if (r.kind === 'lost') return UNKNOWN;
    if (!ok2xx(r.status)) return sendFailure(r.status, namesMessage);
    const key = keyOf(asRecord(parseJson(r.body))?.messageId);
    return key ? { status: 'sent', key } : UNKNOWN;
  }

  async function readJson(path: string, query: Record<string, string>, notFound: 'unknown-chat' | 'unknown-message' | 'unavailable'): Promise<unknown> {
    if (!(await ready())) throw new OpenWaError('unavailable');
    const r = await call({ method: 'GET', path, query, key: true, timeoutMs: t.read, maxBody: MAX_JSON });
    if (r.kind !== 'answer') throw new OpenWaError('unavailable');
    if (r.status === 404) throw new OpenWaError(notFound);
    if (!ok2xx(r.status)) throw new OpenWaError('unavailable');
    const v = parseJson(r.body);
    if (v === undefined) throw new OpenWaError('unavailable');
    return v;
  }

  /** The chat's last `limit` messages as OpenWA has them (live from WhatsApp, oldest first). */
  async function history(chat: string, limit: number): Promise<unknown[]> {
    // includeMedia and deep stay at their defaults (false).
    const v = await readJson(`${sessionPath}/messages/${seg(chat)}/history`, { limit: String(limit) }, 'unknown-chat');
    if (!Array.isArray(v)) throw new OpenWaError('unavailable');
    return v;
  }

  /** A key's OpenWA id in a chat, for a send: exactly the id OpenWA's own history gave. Fails when it is not there (nothing sent yet). */
  async function idForSend(chat: string, key: string): Promise<string | SendResult> {
    try {
      const m = findByKey(await history(chat, HISTORY_WINDOW), key);
      return m ? m.id : failed('unknown-message');
    } catch (err) {
      return failed(err instanceof OpenWaError && err.code === 'unknown-chat' ? 'unknown-chat' : 'unavailable');
    }
  }

  return {
    sendText: (chat, text, o = {}) =>
      neverThrows(async () => {
        if (sendsOff) return failed('unavailable');
        const bad = checkText(chat, text, o.quoteKey);
        if (bad) return failed(bad);
        if (!(await ready())) return failed('unavailable');
        let quotedMessageId: string | undefined;
        if (o.quoteKey !== undefined) {
          const id = await idForSend(chat, o.quoteKey);
          if (typeof id !== 'string') return id;
          quotedMessageId = id;
        }
        // send-text for quotes too (not /reply): only it can turn link previews off (no URL fetch, docs/phase-2b.md §13).
        return send('send-text', { chatId: chat, text, linkPreview: false, ...(quotedMessageId !== undefined ? { quotedMessageId } : {}) }, quotedMessageId !== undefined);
      }),

    sendFile: (chat, file, o = {}) =>
      neverThrows(async () => {
        if (sendsOff) return failed('unavailable');
        const bad = checkFile(chat, file, o.name, o.caption);
        if (bad) return failed(bad);
        if (!(await ready())) return failed('unavailable');
        const image = SEND_AS_IMAGE.has(file.mime);
        const base64 = Buffer.from(file.bytes.buffer, file.bytes.byteOffset, file.bytes.byteLength).toString('base64');
        const payload = { chatId: chat, base64, mimetype: file.mime, ...(image ? {} : { filename: o.name ?? 'file' }), ...(o.caption ? { caption: o.caption } : {}) };
        return send(image ? 'send-image' : 'send-document', payload, false);
      }),

    forward: (o) =>
      neverThrows(async () => {
        if (sendsOff) return failed('unavailable');
        const bad = checkForward(o);
        if (bad) return failed(bad);
        if (!(await ready())) return failed('unavailable');
        const id = await idForSend(o.from, o.key);
        if (typeof id !== 'string') return id;
        return send('forward', { fromChatId: o.from, toChatId: o.to, messageId: id }, true);
      }),

    messages: (chat, o = {}) =>
      typedErrors(async () => {
        checkChatRead(chat, o.beforeKey);
        const limit = readLimit(o.limit, DEFAULT_MESSAGES, HISTORY_WINDOW);
        return pickMessages(await history(chat, o.beforeKey !== undefined ? HISTORY_WINDOW : limit), chat, limit, o.beforeKey);
      }),

    chats: (o = {}) =>
      typedErrors(async () => {
        const limit = readLimit(o.limit, DEFAULT_CHATS, MAX_CHATS);
        const v = await readJson(`${sessionPath}/chats`, { limit: String(limit) }, 'unavailable');
        if (!Array.isArray(v)) throw new OpenWaError('unavailable');
        return v
          .map(normalizeChat)
          .filter((c) => c !== null)
          .slice(0, limit);
      }),

    downloadMedia: (chat, key) =>
      typedErrors(async (): Promise<WaMedia> => {
        checkChatRead(chat, key);
        const m = findByKey(await history(chat, HISTORY_WINDOW), key);
        if (!m || !normalizeMessage(m, chat)?.hasMedia) throw new OpenWaError('unknown-message');
        const r = await call({ method: 'GET', path: `${sessionPath}/messages/${seg(chat)}/${seg(m.id)}/media`, key: true, timeoutMs: t.read, maxBody: MAX_MEDIA, accept: '*/*' });
        if (r.kind !== 'answer') throw new OpenWaError('unavailable');
        if (r.status === 404) throw new OpenWaError('unknown-message');
        if (!ok2xx(r.status)) throw new OpenWaError('unavailable');
        return { bytes: r.body, mime: mediaType(r.headers['content-type'], m.media) };
      }),

    async health() {
      const deadline = Date.now() + t.health;
      const left = () => Math.max(1, deadline - Date.now());
      let healthy = false;
      try {
        const h = await healthAnswer(left());
        if (fits(h)) {
          cleared = true;
          // The session, with the key: ready means WhatsApp is connected (and the key works).
          const r = await call({ method: 'GET', path: sessionPath, key: true, timeoutMs: left(), maxBody: 64 * 1024 });
          healthy = r.kind === 'answer' && ok2xx(r.status) && asRecord(parseJson(r.body))?.status === 'ready';
        }
      } catch {
        healthy = false;
      }
      if (!healthy && (opts.requireFakeMarker || refuseMarker)) cleared = false;
      return healthy;
    },
  };
}

/** A read throws only an OpenWaError: anything else becomes `unavailable` (its message could say too much). */
async function typedErrors<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    throw err instanceof OpenWaError ? err : new OpenWaError('unavailable');
  }
}
