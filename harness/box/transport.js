// One HTTP request to the box, with one fallback (docs/phase-2b.md §8): Tailscale is tried only after a
// connect error on the LAN address (nothing was sent); once connected, any error ends the request, so a
// call the box may be running is never sent twice. Uses node:http (the socket's 'connect' event) with a
// fresh connection per request. Never keep error messages (they carry the address), only a short code.
import http from 'node:http';
import https from 'node:https';

const CODE_RE = /^[A-Z0-9_]{1,40}$/;

/** @param {unknown} err */
const errCode = (err) => {
  const code = /** @type {{ code?: unknown } | null} */ (err)?.code;
  return typeof code === 'string' && CODE_RE.test(code) ? code : 'ERROR';
};

const coded = (code) => Object.assign(new Error(code), { code });

/**
 * @typedef {'connect' | 'network' | 'timeout' | 'too-big'} TransportFailure
 * - connect: no connection was made, nothing was sent;
 * - network: the connection broke after it was made;
 * - timeout: no complete answer in time;
 * - too-big: the answer was over the cap.
 */

/**
 * @typedef {object} Exchange
 * @property {boolean} ok
 * @property {number} [status]
 * @property {string} [text]
 * @property {TransportFailure} [failure]
 * @property {string} [errCode]  a code such as ECONNREFUSED, never a message
 */

/**
 * @typedef {object} ExchangeOptions
 * @property {'GET' | 'POST'} method
 * @property {string} path
 * @property {Record<string, string>} headers
 * @property {string} [body]
 * @property {number} timeoutMs  the whole exchange
 * @property {number} connectTimeoutMs
 * @property {number} maxBytes  the answer's cap
 * @property {import('node:net').LookupFunction} [lookup]
 */

/**
 * One exchange with one address. Never rejects.
 * @param {import('./config.js').BoxAddress} address
 * @param {ExchangeOptions} o
 * @returns {Promise<Exchange>}
 */
function exchange(address, o) {
  return new Promise((resolve) => {
    let connected = false;
    let timedOut = false;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let connectTimer;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let totalTimer;
    /** @param {Exchange} r */
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      resolve(r);
    };
    /** @param {unknown} err */
    const failed = (err) => {
      if (!connected) done({ ok: false, failure: 'connect', errCode: timedOut ? 'CONNECT_TIMEOUT' : errCode(err) });
      else if (timedOut) done({ ok: false, failure: 'timeout', errCode: 'TIMEOUT' });
      else done({ ok: false, failure: 'network', errCode: errCode(err) });
    };

    const headers = { ...o.headers };
    if (o.body !== undefined) headers['content-length'] = String(Buffer.byteLength(o.body));
    /** @type {http.RequestOptions} */
    const options = { host: address.hostname, port: address.port, method: o.method, path: o.path, headers, agent: false };
    if (o.lookup) options.lookup = o.lookup;
    const mod = address.protocol === 'https:' ? https : http;
    let req;
    try {
      req = mod.request(options);
    } catch (err) {
      done({ ok: false, failure: 'connect', errCode: errCode(err) });
      return;
    }

    const onConnect = () => {
      connected = true;
      clearTimeout(connectTimer);
    };
    connectTimer = setTimeout(() => {
      if (!connected) req.destroy(coded('CONNECT_TIMEOUT'));
    }, o.connectTimeoutMs);
    totalTimer = setTimeout(() => {
      timedOut = true;
      req.destroy(coded('TIMEOUT'));
    }, o.timeoutMs);

    req.on('socket', (socket) => {
      if (socket.connecting) socket.once('connect', onConnect);
      else onConnect();
    });
    req.on('error', failed);
    req.on('response', (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > o.maxBytes) {
          done({ ok: false, failure: 'too-big' });
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => done({ ok: true, status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', failed);
      res.on('close', () => {
        if (!res.complete) failed(coded('INCOMPLETE'));
      });
    });
    req.end(o.body);
  });
}

/**
 * @typedef {Exchange & { address: 'lan' | 'tailscale', fallback: boolean }} SendResult
 */

/**
 * The request, with the fallback. One time limit covers both addresses, so a call never outlives its lease.
 * @param {readonly import('./config.js').BoxAddress[]} addresses
 * @param {ExchangeOptions} o
 * @returns {Promise<SendResult>}
 */
export async function send(addresses, o) {
  const deadline = performance.now() + o.timeoutMs;
  /** @type {SendResult | undefined} */
  let last;
  for (let i = 0; i < addresses.length && i < 2; i++) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return { ok: false, failure: last ? 'connect' : 'timeout', errCode: 'TIMEOUT', address: addresses[i].label, fallback: i > 0 };
    const r = await exchange(addresses[i], { ...o, timeoutMs: remaining, connectTimeoutMs: Math.min(o.connectTimeoutMs, remaining) });
    last = { ...r, address: addresses[i].label, fallback: i > 0 };
    // anything but a connect error ends it here: the request may have reached the box
    if (r.ok || r.failure !== 'connect') return last;
  }
  return /** @type {SendResult} */ (last);
}
