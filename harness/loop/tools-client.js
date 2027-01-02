// The loop's HTTP client for ottis-tools (docs/phase-2b.md §3): definitions, event endpoints and /call, with the loop token.
// createToolsClient({ url, token }): url is http://host:port (127.0.0.1 is sent with the Host header
// ottis-tools.localhost:<port>); token is a function called per request and never kept.
// Methods answer with a small result and never throw for a network or HTTP failure; never log, never put the token or a body in an error.
import { request } from 'node:http';
import { LOOPBACK_IPV4, LOOPBACK_IPV6, LOOPBACK_NAME } from '../../http/addresses.js';

const MAX_BODY = 4 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
// /call may run a catch_up or a brief (up to 6 minutes): wait longer
const CALL_TIMEOUT_MS = 7 * 60_000;
/** A URL's hostname for loopback; URL keeps an IPv6 host in brackets. */
const LOOPBACK = new Set([LOOPBACK_IPV4, `[${LOOPBACK_IPV6}]`, LOOPBACK_IPV6, LOOPBACK_NAME]);

/** @param {string} url */
function parse(url) {
  const u = new URL(url);
  if (u.protocol !== 'http:' || u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) {
    throw new TypeError('the tools URL must be http://host:port, without credentials or a path');
  }
  const port = u.port || '80';
  const host = LOOPBACK.has(u.hostname) ? `ottis-tools.localhost:${port}` : `${u.hostname}:${port}`;
  return { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: Number(port), host };
}

/**
 * @param {{url: string, token: () => string, timeoutMs?: number, callTimeoutMs?: number}} opts
 */
export function createToolsClient({ url, token, timeoutMs = TIMEOUT_MS, callTimeoutMs = CALL_TIMEOUT_MS }) {
  const target = parse(url);

  /** One request: {status, headers, json}, or {status: 0} on a network failure. */
  function send(method, path, body, limit = timeoutMs) {
    return new Promise((resolve) => {
      let wrote = false;
      let key;
      try {
        key = token();
      } catch {
        return resolve({ status: 0, headers: {}, json: undefined });
      }
      if (typeof key !== 'string' || key.length === 0) return resolve({ status: 0, headers: {}, json: undefined });
      const text = body === undefined ? undefined : JSON.stringify(body);
      const headers = { host: target.host, authorization: `Bearer ${key}`, accept: 'application/json' };
      if (text !== undefined) {
        headers['content-type'] = 'application/json';
        headers['content-length'] = String(Buffer.byteLength(text));
      }
      const req = request({ hostname: target.hostname, port: target.port, method, path: `/tools/v1/${path}`, headers, setHost: false, timeout: limit }, (res) => {
        const parts = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) return res.destroy();
          parts.push(c);
        });
        res.on('error', () => resolve({ status: 0, headers: {}, json: undefined, sent: true }));
        res.on('close', () => {
          if (size > MAX_BODY) return resolve({ status: 0, headers: {}, json: undefined, sent: true });
          const raw = Buffer.concat(parts).toString('utf8');
          let json;
          try {
            json = raw ? JSON.parse(raw) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json, raw });
        });
      });
      req.on('timeout', () => req.destroy());
      // sent: the request went out whole, so the outcome is unknown to us
      req.on('finish', () => {
        wrote = true;
      });
      req.on('error', () => resolve({ status: 0, headers: {}, json: undefined, sent: wrote }));
      req.end(text);
    });
  }

  const eventPath = (id, what) => `events/${encodeURIComponent(id)}/${what}`;

  return {
    async definitions() {
      const r = await send('GET', 'definitions');
      if (r.status !== 200 || !Array.isArray(r.json)) return { ok: false, reason: r.status === 0 ? 'tools-unreachable' : `definitions-${r.status}` };
      const etag = typeof r.headers.etag === 'string' ? r.headers.etag : null;
      return { ok: true, tools: r.json, etag };
    },
    async take() {
      const r = await send('POST', 'events/take');
      if (r.status === 204) return { ok: true, empty: true };
      if (r.status === 200 && r.json && typeof r.json.event_id === 'string') return { ok: true, empty: false, eventId: r.json.event_id, view: r.json.view ?? null };
      return { ok: false, reason: r.status === 0 ? 'tools-unreachable' : `take-${r.status}` };
    },
    async lease(eventId) {
      const r = await send('POST', eventPath(eventId, 'lease'));
      return r.status === 200 ? { ok: true } : { ok: false, code: r.json?.error ?? 'unavailable' };
    },
    async modelCall(eventId) {
      const r = await send('POST', eventPath(eventId, 'model-call'));
      if (r.status === 200) return { ok: true, remaining: Number(r.json?.remaining ?? 0) };
      if (r.status === 409 || r.status === 404) return { ok: false, code: r.json?.error === 'cap-reached' ? 'cap-reached' : 'no-event' };
      return { ok: false, code: 'unavailable' };
    },
    async call({ eventId, toolUseId, name, input }) {
      const r = await send('POST', 'call', { event_id: eventId, tool_use_id: toolUseId, name, input }, callTimeoutMs);
      if (r.status === 200 && r.json && typeof r.json === 'object' && 'content' in r.json) return { ok: true, isError: r.json.is_error === true, content: r.json.content };
      // a failure after the request went out is an unknown outcome
      return { ok: false, status: r.status, unknown: r.status === 0 && r.sent === true };
    },
    async done(eventId, outcome, code) {
      const r = await send('POST', eventPath(eventId, 'done'), code ? { outcome, code } : { outcome });
      return { ok: r.status === 200 };
    },
  };
}
