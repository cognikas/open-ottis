// The fake WhatsApp behind HTTP (docs/phase-2b.md §11): the OpenWA 0.23.7 routes the real adapter uses, over the same state as the in-process fake.
// Routes under /__fake/ plan failures, add chats and incoming messages, and read the sends and requests.
// GET /api/health carries the fake's marker; everything else needs the fake's key. Binds 127.0.0.1 unless told otherwise. Not in the tools image.
//   node tools/openwa/fake-server.ts   (OTTIS_OPENWA_FAKE_PORT, 0 when unset; OTTIS_OPENWA_FAKE_BIND)
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOOPBACK_IPV4 } from 'ottis/http/addresses';
import { readJson } from '../http.ts';
import { createFakeWhatsApp, FAKE_API_KEY, FAKE_MARKER, MAX_KEPT_SENDS, refusalStatus } from './fake.ts';
import type { DeliverInput, FakeFailure, FakeWhatsApp, IncomingInput } from './fake.ts';
import { asRecord, CHAT_ID, HISTORY_WINDOW, MAX_CAPTION, MAX_FILE, MAX_TEXT, MIME, PERSON_ID } from './types.ts';

export interface FakeServerOptions {
  wa?: FakeWhatsApp;
  host?: string;
  port?: number;
  session?: string;
  apiKey?: string;
}

/** One request the fake got: its path as sent, and whether it carried a key (and the right one). */
export interface FakeRequest {
  method: string;
  path: string;
  withKey: boolean;
  keyOk: boolean;
}

export interface FakeServer {
  url: string;
  port: number;
  wa: FakeWhatsApp;
  requests: FakeRequest[];
  close(): Promise<void>;
}

/** A 16 MiB file in base64, with room for the JSON around it. */
const MAX_SEND_BODY = 24 * 1024 * 1024;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** The request log keeps the last ones only, as the sends (MAX_KEPT_SENDS). */
const MAX_KEPT_REQUESTS = MAX_KEPT_SENDS;
const REFUSALS = Object.freeze({ 'not-ready': 'Session is not connected', chat: 'The recipient could not be addressed', message: 'Message not found' });

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': String(Buffer.byteLength(text)) });
  res.end(text);
}

const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
const chat = (v: unknown): v is string => typeof v === 'string' && CHAT_ID.test(v);

function bytesOf(v: unknown): Buffer | null {
  if (typeof v !== 'string' || v.length === 0 || v.length % 4 !== 0 || !BASE64.test(v)) return null;
  const bytes = Buffer.from(v, 'base64');
  return bytes.length > 0 && bytes.length <= MAX_FILE ? bytes : null;
}

/** A send's body as OpenWA's DTOs have it; null when OpenWA would answer 400. */
function sendInput(op: string, b: Record<string, unknown>): DeliverInput | null {
  if (op === 'send-text') {
    if (!chat(b.chatId) || !str(b.text, MAX_TEXT) || b.text === '') return null;
    if (b.quotedMessageId !== undefined && !str(b.quotedMessageId, 256)) return null;
    if (b.linkPreview !== undefined && typeof b.linkPreview !== 'boolean') return null;
    return {
      op: 'text',
      chat: b.chatId,
      text: b.text,
      ...(typeof b.quotedMessageId === 'string' ? { quotedId: b.quotedMessageId } : {}),
      ...(typeof b.linkPreview === 'boolean' ? { linkPreview: b.linkPreview } : {}),
    };
  }
  if (op === 'send-image' || op === 'send-document') {
    const bytes = bytesOf(b.base64);
    if (!chat(b.chatId) || !bytes || typeof b.mimetype !== 'string' || !MIME.test(b.mimetype)) return null;
    if ((b.filename !== undefined && !str(b.filename, 255)) || (b.caption !== undefined && !str(b.caption, MAX_CAPTION))) return null;
    return {
      op: op === 'send-image' ? 'image' : 'document',
      chat: b.chatId,
      bytes,
      mime: b.mimetype,
      ...(typeof b.filename === 'string' ? { name: b.filename } : {}),
      ...(typeof b.caption === 'string' ? { caption: b.caption } : {}),
    };
  }
  if (op === 'forward') {
    if (!chat(b.fromChatId) || !chat(b.toChatId) || !str(b.messageId, 256)) return null;
    return { op: 'forward', chat: b.toChatId, fromChat: b.fromChatId, messageId: b.messageId };
  }
  return null;
}

function failureOf(v: unknown): FakeFailure | null {
  const f = asRecord(v);
  if (f?.mode === 'before') return { mode: 'before' };
  if (f?.mode === 'after' && (f.as === undefined || f.as === 'error' || f.as === 'drop' || f.as === 'garbage')) return f.as === undefined ? { mode: 'after' } : { mode: 'after', as: f.as };
  if (f?.mode === 'delay' && typeof f.ms === 'number' && Number.isInteger(f.ms) && f.ms >= 0 && f.ms <= 120_000) return { mode: 'delay', ms: f.ms };
  return null;
}

function incomingOf(v: Record<string, unknown>): IncomingInput | null {
  const media = asRecord(v.media);
  const bytes = media ? bytesOf(media.base64) : null;
  if (media && (!bytes || typeof media.mime !== 'string' || !MIME.test(media.mime))) return null;
  if (v.from !== undefined && !(typeof v.from === 'string' && PERSON_ID.test(v.from))) return null;
  if (v.mentions !== undefined && !(Array.isArray(v.mentions) && v.mentions.every((m) => typeof m === 'string' && PERSON_ID.test(m)))) return null;
  return {
    ...(str(v.body, 65536) ? { body: v.body } : {}),
    ...(str(v.type, 40) ? { type: v.type } : {}),
    ...(typeof v.from === 'string' ? { from: v.from } : {}),
    ...(typeof v.fromMe === 'boolean' ? { fromMe: v.fromMe } : {}),
    ...(typeof v.quoteKey === 'string' ? { quoteKey: v.quoteKey } : {}),
    ...(Array.isArray(v.mentions) ? { mentions: v.mentions as string[] } : {}),
    ...(media && bytes ? { media: { bytes, mime: String(media.mime), ...(str(media.filename, 255) ? { filename: media.filename } : {}) } } : {}),
    ...(v.isForwarded === true ? { isForwarded: true } : {}),
  };
}

export async function startFakeOpenWaServer(opts: FakeServerOptions = {}): Promise<FakeServer> {
  const wa = opts.wa ?? createFakeWhatsApp();
  const session = opts.session ?? 'ottis';
  const apiKey = opts.apiKey ?? FAKE_API_KEY;
  const requests: FakeRequest[] = [];
  const timers = new Set<NodeJS.Timeout>();

  async function control(req: IncomingMessage, res: ServerResponse, segs: string[]): Promise<void> {
    const [what] = segs;
    if (req.method === 'GET' && what === 'sends') return json(res, 200, wa.sends);
    if (req.method === 'GET' && what === 'requests') return json(res, 200, requests);
    if (req.method !== 'POST') return json(res, 404, { message: 'Not found' });
    const body = await readJson(req, MAX_SEND_BODY);
    const b = body.ok ? asRecord(body.value) : null;
    if (!b) return json(res, 400, { message: 'Bad request' });
    if (what === 'fail') {
      const f = failureOf(b);
      if (!f) return json(res, 400, { message: 'Bad failure' });
      wa.failNext(f);
      return json(res, 200, { planned: f });
    }
    if (what === 'chat' && chat(b.id)) {
      wa.addChat(b.id, str(b.name, 200) ? b.name : '');
      return json(res, 200, { id: b.id });
    }
    if (what === 'receive' && chat(b.chat)) {
      const input = incomingOf(b);
      return input ? json(res, 201, { key: wa.receive(b.chat, input) }) : json(res, 400, { message: 'Bad message' });
    }
    if (what === 'state') {
      if (typeof b.healthy === 'boolean') wa.state.healthy = b.healthy;
      if (typeof b.marker === 'boolean') wa.state.marker = b.marker;
      if (typeof b.historyDown === 'boolean') wa.state.historyDown = b.historyDown;
      return json(res, 200, wa.state);
    }
    return json(res, 404, { message: 'Not found' });
  }

  async function sendRoute(req: IncomingMessage, res: ServerResponse, op: string): Promise<void> {
    const body = await readJson(req, MAX_SEND_BODY);
    if (!body.ok) return json(res, body.code === 'too-large' ? 413 : 400, { message: 'Bad request' });
    const b = asRecord(body.value);
    const input = b ? sendInput(op, b) : null;
    if (!input) return json(res, 400, { message: 'Bad request' });
    const d = wa.deliver(input);
    // Refused (nothing sent): as OpenWA answers. An unresolvable quotedMessageId fails the send (404), never sends it unquoted.
    if (d.outcome === 'failed') return json(res, refusalStatus(d, input.op), { message: REFUSALS[d.refused ?? 'not-ready'] });
    if (d.failure?.mode === 'after') {
      // Delivered; now the answer goes wrong.
      if (d.failure.as === 'drop') return void req.socket.destroy();
      if (d.failure.as === 'garbage') {
        res.writeHead(201, { 'content-type': 'application/json' });
        return void res.end('{"messageId":');
      }
      return json(res, 500, { message: 'Internal server error' });
    }
    const answer = () => {
      if (!res.destroyed && !res.writableEnded) json(res, 201, { messageId: d.message?.id, timestamp: d.message?.timestamp });
    };
    if (d.failure?.mode !== 'delay') return answer();
    const timer = setTimeout(() => {
      timers.delete(timer);
      answer();
    }, d.failure.ms);
    timers.add(timer);
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://fake.invalid');
    const key = req.headers['x-api-key'];
    requests.push({ method: req.method ?? '', path: url.pathname, withKey: key !== undefined, keyOk: key === apiKey });
    requests.splice(0, Math.max(0, requests.length - MAX_KEPT_REQUESTS));
    let segs: string[];
    try {
      segs = url.pathname.split('/').slice(1).map(decodeURIComponent);
    } catch {
      return json(res, 400, { message: 'Bad path' });
    }
    if (segs[0] === '__fake') return key === apiKey ? control(req, res, segs.slice(1)) : json(res, 401, { message: 'Unauthorized' });
    if (req.method === 'GET' && segs.length === 2 && segs[0] === 'api' && segs[1] === 'health') {
      if (!wa.state.healthy) return json(res, 503, { status: 'error' });
      return json(res, 200, { status: 'ok', timestamp: new Date().toISOString(), ...(wa.state.marker ? { ottisFake: FAKE_MARKER } : {}) });
    }
    if (segs[0] !== 'api' || segs[1] !== 'sessions' || segs.length < 3) return json(res, 404, { message: 'Not found' });
    if (key !== apiKey) return json(res, 401, { message: 'Unauthorized' });
    if (segs[2] !== session) return json(res, 404, { message: 'Session not found' });
    const rest = segs.slice(3);
    const at = new Date().toISOString();
    if (req.method === 'GET' && rest.length === 0) {
      return json(res, 200, { id: session, name: session, status: wa.state.healthy ? 'ready' : 'disconnected', engineLoaded: true, createdAt: at, updatedAt: at });
    }
    if (req.method === 'POST' && rest.length === 2 && rest[0] === 'messages') return sendRoute(req, res, rest[1] ?? '');
    if (req.method !== 'GET') return json(res, 404, { message: 'Not found' });
    if (!wa.state.healthy) return json(res, 409, { message: 'Session is not connected' });
    const limit = Number(url.searchParams.get('limit') ?? '50');
    if (rest.length === 1 && rest[0] === 'chats') return json(res, 200, wa.chatList(Number.isInteger(limit) && limit > 0 ? Math.min(limit, 1000) : 1000));
    if (rest.length === 3 && rest[0] === 'messages' && rest[2] === 'history') {
      // historyDown: get_history's reads of the latest messages fail; the adapter's full-window reads still answer.
      if (wa.state.historyDown && !(Number.isInteger(limit) && limit >= HISTORY_WINDOW)) return json(res, 409, { message: 'Session is not connected' });
      const history = wa.history(rest[1] ?? '', Number.isInteger(limit) && limit > 0 ? limit : 50);
      return history ? json(res, 200, history) : json(res, 404, { message: 'Chat not found' });
    }
    if (rest.length === 4 && rest[0] === 'messages' && rest[3] === 'media') {
      const file = wa.mediaOf(rest[1] ?? '', rest[2] ?? '');
      if (!file) return json(res, 404, { message: 'No stored media' });
      res.writeHead(200, { 'content-type': file.mime, 'content-length': String(file.bytes.length), 'content-disposition': 'attachment' });
      return void res.end(file.bytes);
    }
    return json(res, 404, { message: 'Not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) json(res, 500, { message: 'Internal server error' });
      else res.destroy();
    });
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(opts.port ?? 0, opts.host ?? LOOPBACK_IPV4, () => done());
  });
  const address = server.address();
  const port = address !== null && typeof address === 'object' ? address.port : 0;
  const host = opts.host ?? LOOPBACK_IPV4;
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    port,
    wa,
    requests,
    close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      server.closeAllConnections();
      return new Promise((done) => server.close(() => done()));
    },
  };
}

// Run directly: listen until stopped.
if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.OTTIS_OPENWA_FAKE_PORT ?? '0');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('fake OpenWA: OTTIS_OPENWA_FAKE_PORT must be a port number');
    process.exit(1);
  }
  const s = await startFakeOpenWaServer({ port, host: process.env.OTTIS_OPENWA_FAKE_BIND || LOOPBACK_IPV4 });
  console.log(`fake OpenWA: listening on ${s.url}`);
}
