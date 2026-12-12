// The HTTP edge of ottis-tools (docs/phase-2b.md §2): the guards every request passes before any route, JSON responses, capped body readers.
// Guards, in order: exact Host allowlist (421); no browser (Origin or Sec-Fetch headers: 403); cookies dropped; GET and POST only (405);
// /healthz or a path under /tools/v1/ (404); a body only on POST, its declared length within the route's cap (413).
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Transform } from 'node:stream';
import type { TransformCallback } from 'node:stream';
import { baseSecurityHeaders, isAllowedHost, isApiPath, MAX_API_BODY } from 'ottis/http/guard';
import { HTTP_ERRORS } from './errors.ts';
import type { HttpErrorCode } from './errors.ts';

export { MAX_API_BODY };
/** File posts: raw bodies up to 16 MiB, streamed through capStream. */
export const MAX_FILE_BODY = 16 * 1024 * 1024;
/** Relayed media: the volume's directory and the mode of every file written there. A file is never executable, opened or parsed, and is named at random (docs/phase-2b.md §6). */
export const MEDIA_DIR = '/data/media';
export const MEDIA_FILE_MODE = 0o600;
export const API_PREFIX = '/tools/v1/';
export const HEALTH_PATH = '/healthz';
export const MAX_URL = 2048;

/** The one host name; ottis-tools:<port> is the same service on the internal network. */
export const TOOLS_HOST = 'ottis-tools.localhost';

/** The Host values the service answers to: ottis-tools.localhost:<port> and ottis-tools:<port>. */
export function hostAllowlist(port: number, extra: readonly string[] = []): readonly string[] {
  return Object.freeze([`${TOOLS_HOST}:${port}`, `ottis-tools:${port}`, ...extra.map((h) => h.toLowerCase())]);
}

const BASE_HEADERS = Object.entries({ ...baseSecurityHeaders(), 'Cache-Control': 'no-store' });

export function setBaseHeaders(res: ServerResponse): void {
  for (const [k, v] of BASE_HEADERS) res.setHeader(k, v);
}

/** A JSON response (the body is serialized here; nothing else ever writes one). */
export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  sendBytes(res, status, bytes, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
}

export function sendBytes(res: ServerResponse, status: number, bytes: Buffer, headers: Record<string, string>): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.statusCode = status;
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.setHeader('Content-Length', String(bytes.length));
  res.end(bytes);
}

/** A request-level error: its status and {error, message}. */
export function sendError(res: ServerResponse, code: HttpErrorCode, headers: Record<string, string> = {}): void {
  const { status, message } = HTTP_ERRORS[code];
  sendJson(res, status, { error: code, message }, headers);
}

/** Ends a request whose body will not be read: answers, then closes the connection. */
export function refuseAndClose(res: ServerResponse, code: HttpErrorCode): void {
  sendError(res, code, { Connection: 'close' });
}

export type GuardResult = { ok: true; kind: 'health' | 'api'; path: string; query: URLSearchParams } | { ok: false; code: HttpErrorCode };

/** Headers only browsers send. Their presence alone refuses the request: no browser calls this API. */
const BROWSER_HEADERS = ['origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest'] as const;

/** The guards every request passes. Drops the Cookie header. Pure apart from that. */
export function guardRequest(req: IncomingMessage, hosts: readonly string[]): GuardResult {
  Reflect.deleteProperty(req.headers, 'cookie');
  if (!isAllowedHost(req.headers.host, hosts)) return { ok: false, code: 'misdirected' };
  if (BROWSER_HEADERS.some((h) => req.headers[h] !== undefined)) return { ok: false, code: 'forbidden' };
  const url = req.url ?? '';
  if (url.length > MAX_URL) return { ok: false, code: 'uri-too-long' };
  if (!url.startsWith('/') || url.includes('#')) return { ok: false, code: 'bad-request' };
  const method = req.method ?? '';
  if (method !== 'GET' && method !== 'POST') return { ok: false, code: 'method-not-allowed' };
  const [path = '', search = ''] = url.split('?', 2);
  const query = new URLSearchParams(search);
  const hasBody = req.headers['transfer-encoding'] !== undefined || (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0');
  if (method === 'GET' && hasBody) return { ok: false, code: 'bad-request' };
  if (path === HEALTH_PATH) return method === 'GET' ? { ok: true, kind: 'health', path, query } : { ok: false, code: 'method-not-allowed' };
  if (!isApiPath(url, API_PREFIX)) return { ok: false, code: 'not-found' };
  return { ok: true, kind: 'api', path, query };
}

/** The declared Content-Length: a number, null when there is none, NaN when it is not one. */
export function declaredLength(req: IncomingMessage): number | null {
  const raw = req.headers['content-length'];
  if (raw === undefined) return null;
  return /^[0-9]{1,12}$/.test(raw) ? Number(raw) : Number.NaN;
}

export type BodyResult = { ok: true; body: Buffer } | { ok: false; code: 'too-large' | 'bad-request' };

/**
 * Reads a whole body of at most `max` bytes. A declared length over the cap is refused before a byte is read;
 * a body that grows past it is refused as soon as it does. A client that left is bad-request at once.
 */
export function readCapped(req: IncomingMessage, max: number): Promise<BodyResult> {
  const declared = declaredLength(req);
  if (declared !== null && Number.isNaN(declared)) return Promise.resolve({ ok: false, code: 'bad-request' });
  if (declared !== null && declared > max) return Promise.resolve({ ok: false, code: 'too-large' });
  if (req.destroyed || req.readableAborted) return Promise.resolve({ ok: false, code: 'bad-request' });
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (r: BodyResult) => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onFail);
      req.off('aborted', onClose);
      req.off('close', onClose);
      if (!r.ok) req.pause();
      resolve(r);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > max) return finish({ ok: false, code: 'too-large' });
      chunks.push(chunk);
    };
    const onEnd = () => finish({ ok: true, body: Buffer.concat(chunks, size) });
    const onFail = () => finish({ ok: false, code: 'bad-request' });
    const onClose = () => finish({ ok: false, code: 'bad-request' });
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onFail);
    req.on('aborted', onClose);
    req.on('close', onClose);
  });
}

/** A stream stage that fails once more than `max` bytes went through. */
export function capStream(max: number): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
      size += chunk.length;
      if (size > max) cb(Object.assign(new Error('body too large'), { code: 'too-large' }));
      else cb(null, chunk);
    },
  });
}

export type JsonResult = { ok: true; value: unknown } | { ok: false; code: 'too-large' | 'bad-request' | 'unsupported-media-type' };

/** A JSON body: Content-Type application/json, at most `max` bytes, strict UTF-8, one JSON value. */
export async function readJson(req: IncomingMessage, max = MAX_API_BODY): Promise<JsonResult> {
  const type = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'application/json') return { ok: false, code: 'unsupported-media-type' };
  const body = await readCapped(req, max);
  if (!body.ok) return body;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(body.body);
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, code: 'bad-request' };
  }
}
