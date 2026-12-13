// The box's addresses and key (docs/phase-2b.md §2, §8). Addresses come only from the environment, LAN first,
// then Tailscale. Plain http: only to loopback or Tailscale unless OTTIS_BOX_ALLOW_PLAIN_HTTP=1.
// Never put an address or the key in an error, a result or a log line: errors name the variable only.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import net from 'node:net';

/** The compose secret inside a container. Outside Docker, OTTIS_BOX_KEY_FILE names the file. */
export const DOCKER_KEY_FILE = '/run/secrets/box_key';

/** In order: the next one is the fallback, tried once, only on a connect error. */
const ADDRESS_VARS = Object.freeze([
  ['lan', 'OTTIS_BOX_LAN_URL'],
  ['tailscale', 'OTTIS_BOX_TAILSCALE_URL'],
]);
const PLAIN_HTTP_VAR = 'OTTIS_BOX_ALLOW_PLAIN_HTTP';

/** A key is one header value: visible ASCII, no spaces. */
const KEY_RE = /^[\x21-\x7e]{1,4096}$/;
const KEY_MAX_BYTES = 4096;

export class BoxConfigError extends Error {
  /** @param {string} message  never a value from the environment */
  constructor(message) {
    super(message);
    this.name = 'BoxConfigError';
  }
}

/**
 * The 8 groups of an IPv6 address (as URL normalizes it: lowercase, compressed), or null.
 * @param {string} addr
 * @returns {number[] | null}
 */
function ipv6Groups(addr) {
  if (!net.isIPv6(addr)) return null;
  let text = addr;
  // an embedded IPv4 tail (::ffff:1.2.3.4) as two groups
  const v4 = /(?<!\d)(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') : [text, null];
  const parse = (s) => (s ? s.split(':').map((h) => Number.parseInt(h, 16)) : []);
  const front = parse(head);
  const back = tail === null ? [] : parse(tail);
  const groups = tail === null ? front : [...front, ...new Array(8 - front.length - back.length).fill(0), ...back];
  return groups.length === 8 ? groups : null;
}

/**
 * Loopback or Tailscale: where plain http: is allowed without the opt-in.
 * @param {string} hostname  without IPv6 brackets, lowercase
 */
export function isProtectedHost(hostname) {
  if (hostname === 'localhost' || hostname.endsWith('.ts.net')) return true;
  if (net.isIPv4(hostname)) {
    const [a, b] = hostname.split('.').map(Number);
    return a === 127 || (a === 100 && b >= 64 && b <= 127);
  }
  const g = ipv6Groups(hostname);
  if (!g) return false;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  return g[0] === 0xfd7a && g[1] === 0x115c && g[2] === 0xa1e0; // Tailscale's ULA, /48
}

/**
 * @typedef {object} BoxAddress
 * @property {'lan' | 'tailscale'} label  the only thing logs and results say about an address
 * @property {'http:' | 'https:'} protocol
 * @property {string} hostname  without IPv6 brackets
 * @property {number} port
 */

/**
 * An http(s) origin with no credentials, path, query or fragment; plain http: only to a protected host or with the opt-in.
 * @param {string} value
 * @param {string} name  the variable, for the error message
 * @param {'lan' | 'tailscale'} label
 * @param {boolean} [allowPlainHttp]
 * @returns {BoxAddress}
 */
export function parseBoxUrl(value, name, label, allowPlainHttp = false) {
  const bad = (what) => new BoxConfigError(`${name} ${what}`);
  if (/[?#\s]/.test(value)) throw bad('must have no query, fragment or spaces');
  let url;
  try {
    url = new URL(value);
  } catch {
    throw bad('is not a URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bad('must be an http or https URL');
  if (url.username || url.password || value.includes('@')) throw bad('must not carry credentials');
  if (url.pathname !== '/' || url.search || url.hash) throw bad('must have no path, query or fragment');
  if (!url.hostname) throw bad('has no host');
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (url.protocol === 'http:' && !allowPlainHttp && !isProtectedHost(hostname)) {
    throw bad(`must use https unless its host is loopback or Tailscale (or set ${PLAIN_HTTP_VAR}=1 to send the key and chat text unencrypted on the LAN)`);
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return Object.freeze({ label, protocol: /** @type {'http:' | 'https:'} */ (url.protocol), hostname, port });
}

/**
 * @typedef {object} BoxConfig
 * @property {readonly BoxAddress[]} addresses  one or two, LAN first
 * @property {string} keyFile
 */

/**
 * Reads the addresses, the plain-http opt-in and the key file's path from the environment.
 * @param {Record<string, string | undefined>} env
 * @returns {BoxConfig}
 */
export function readBoxConfig(env) {
  const optIn = env[PLAIN_HTTP_VAR]?.trim() ?? '';
  if (!['', '0', '1'].includes(optIn)) throw new BoxConfigError(`${PLAIN_HTTP_VAR} must be 1, 0 or empty`);
  /** @type {BoxAddress[]} */
  const addresses = [];
  for (const [label, name] of ADDRESS_VARS) {
    const value = env[name]?.trim();
    if (value) addresses.push(parseBoxUrl(value, name, /** @type {'lan' | 'tailscale'} */ (label), optIn === '1'));
  }
  if (addresses.length === 0) throw new BoxConfigError('set OTTIS_BOX_LAN_URL or OTTIS_BOX_TAILSCALE_URL');
  const keyFile = env.OTTIS_BOX_KEY_FILE?.trim() || DOCKER_KEY_FILE;
  return Object.freeze({ addresses: Object.freeze(addresses), keyFile });
}

/**
 * @typedef {{ ok: true, key: string } | { ok: false, reason: 'key-missing' | 'key-unreadable' | 'key-not-file' | 'key-too-big' | 'key-malformed' }} KeyRead
 */

/**
 * The key, read now from a regular file of at most 4 KiB; a FIFO, a device or a big file fails at once
 * (O_NONBLOCK). The reason is a fixed word; the path and the error are not kept.
 * @param {string} keyFile
 * @returns {Promise<KeyRead>}
 */
export async function readKey(keyFile) {
  let fh;
  try {
    fh = await open(keyFile, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return { ok: false, reason: /** @type {{ code?: unknown }} */ (err)?.code === 'ENOENT' ? 'key-missing' : 'key-unreadable' };
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, reason: 'key-not-file' };
    if (st.size > KEY_MAX_BYTES) return { ok: false, reason: 'key-too-big' };
    const buf = Buffer.alloc(KEY_MAX_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const key = bytesRead > KEY_MAX_BYTES ? null : buf.subarray(0, bytesRead).toString('utf8').trim();
    buf.fill(0);
    if (key === null) return { ok: false, reason: 'key-too-big' };
    return KEY_RE.test(key) ? { ok: true, key } : { ok: false, reason: 'key-malformed' };
  } catch {
    return { ok: false, reason: 'key-unreadable' };
  } finally {
    await fh.close().catch(() => {});
  }
}
