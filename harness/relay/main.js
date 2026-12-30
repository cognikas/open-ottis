// The box relay (docs/phase-3.md §8): under rootless Podman (docker-compose.podman.yml) the loop's only way to the model server.
// Each connection it accepts is forwarded as plain TCP to one fixed target; nothing is read, kept or changed. A target it
// cannot reach gets the client an HTTP 503, so the box client sees an answer, not a broken call.
//   OTTIS_RELAY_TARGET       host:port of the model server: host.docker.internal, host.containers.internal, or a
//                            Tailscale address, 100.64.0.0/10 or [fd7a:115c:a1e0::/48] (required)
//   OTTIS_RELAY_LISTEN_HOST  the one container address it listens on, an IP literal; never 0.0.0.0 or :: (required)
//   OTTIS_RELAY_LISTEN_PORT  the port it listens on (default 8081)
//   OTTIS_RELAY_ALLOW_FROM   the one peer address it serves, an IP literal (required); any other peer is dropped
// Logs fixed words, counts and error codes only, never the target's or a peer's address.
import net from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export class RelayConfigError extends Error {}

export const DEFAULT_LISTEN_PORT = 8081;
/** The target must accept within this, or the client gets UNAVAILABLE. */
export const CONNECT_TIMEOUT_MS = 5_000;
/** A socket silent this long closes its pair; above the box client's longest exchange (90 s, harness/box/settings.js). */
export const IDLE_TIMEOUT_MS = 120_000;
/** Pairs open at once; a connection over the cap is closed as it arrives. */
export const MAX_CONNECTIONS = 8;
/** After a stop signal, open pairs get this long to finish; then they are cut. */
export const GRACE_MS = 100_000;
/** The answer when the target cannot be reached. */
export const UNAVAILABLE = 'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n';
/** After UNAVAILABLE, the client's connection is dropped this long later at the latest. */
export const UNAVAILABLE_LINGER_MS = 1_000;
/** At most one 'refused' line per reason this often, with the count since the last one. */
export const REFUSED_LOG_EVERY_MS = 60_000;

/** The container runtime's names for this host. */
const HOST_NAMES = new Set(['host.docker.internal', 'host.containers.internal']);
const TAILSCALE_V4 = new net.BlockList();
TAILSCALE_V4.addSubnet('100.64.0.0', 10, 'ipv4');
const TAILSCALE_V6 = new net.BlockList();
TAILSCALE_V6.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
const UNSPECIFIED = new net.BlockList();
UNSPECIFIED.addAddress('0.0.0.0', 'ipv4');
UNSPECIFIED.addAddress('::', 'ipv6');

const PORT_RE = /^[1-9]\d{0,4}$/;
const CODE_RE = /^[A-Z0-9_]{1,40}$/;

/** @param {unknown} text @returns {number | null} */
const portOf = (text) => (typeof text === 'string' && PORT_RE.test(text) && Number(text) <= 65535 ? Number(text) : null);

/** @param {unknown} err  a short code such as ECONNREFUSED, never a message (it can carry the address) */
const codeOf = (err) => {
  const code = /** @type {{ code?: unknown } | null} */ (err)?.code;
  return typeof code === 'string' && CODE_RE.test(code) ? code : 'ERROR';
};

/**
 * host:port or [IPv6]:port, split; the host is not checked here (allowedTarget).
 * @param {unknown} value
 * @returns {{ host: string, port: number } | null}
 */
export function parseTarget(value) {
  if (typeof value !== 'string') return null;
  let host;
  let portText;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0 || value[close + 1] !== ':') return null;
    host = value.slice(1, close);
    portText = value.slice(close + 2);
    if (!net.isIPv6(host)) return null;
  } else {
    const colon = value.lastIndexOf(':');
    if (colon < 0) return null;
    host = value.slice(0, colon);
    portText = value.slice(colon + 1);
    if (host === '' || host.includes(':')) return null;
  }
  const port = portOf(portText);
  return port === null ? null : { host, port };
}

/**
 * This host, by the runtime's name for it, or a Tailscale address: the places plain http may go (as in
 * isProtectedHost, harness/box/config.js), loopback excluded, since in the relay's container it is the relay itself.
 * @param {string} host  without brackets
 */
export function allowedTarget(host) {
  if (HOST_NAMES.has(host)) return true;
  if (host.includes('%')) return false;
  if (net.isIPv4(host)) return TAILSCALE_V4.check(host, 'ipv4');
  if (net.isIPv6(host)) return TAILSCALE_V6.check(host, 'ipv6');
  return false;
}

/** @param {string} address @returns {'ipv4' | 'ipv6' | null} */
const familyOf = (address) => (net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null);

/** An IPv4-mapped IPv6 address (::ffff:a.b.c.d) as IPv4; any other as given. @param {string} address */
function unmapped(address) {
  const prefix = '::ffff:';
  const tail = address.slice(prefix.length);
  return address.toLowerCase().startsWith(prefix) && net.isIPv4(tail) ? tail : address;
}

/** One IP address, not a zone, not 0.0.0.0 or ::. @param {unknown} host */
function oneAddress(host) {
  if (typeof host !== 'string' || host.includes('%')) return false;
  const family = familyOf(host);
  return family !== null && !UNSPECIFIED.check(host, family);
}

/** The config from env; throws RelayConfigError (naming a variable, never a value). */
export function readConfig(env) {
  const target = parseTarget(env.OTTIS_RELAY_TARGET);
  if (!target || !allowedTarget(target.host)) {
    throw new RelayConfigError(
      'OTTIS_RELAY_TARGET must be host:port, the host one of host.docker.internal, host.containers.internal, a Tailscale IPv4 address (100.64.0.0/10) or a bracketed Tailscale IPv6 address (fd7a:115c:a1e0::/48); no scheme, path or credentials',
    );
  }
  const listenHost = env.OTTIS_RELAY_LISTEN_HOST;
  if (!oneAddress(listenHost)) throw new RelayConfigError('OTTIS_RELAY_LISTEN_HOST must be one IP address of the container, not 0.0.0.0 or ::');
  const listenPort = portOf(env.OTTIS_RELAY_LISTEN_PORT || String(DEFAULT_LISTEN_PORT));
  if (listenPort === null) throw new RelayConfigError('OTTIS_RELAY_LISTEN_PORT must be a port, 1 to 65535');
  const allowFrom = env.OTTIS_RELAY_ALLOW_FROM;
  if (!oneAddress(allowFrom)) throw new RelayConfigError('OTTIS_RELAY_ALLOW_FROM must be one IP address, the loop\'s, not 0.0.0.0 or ::');
  return { targetHost: target.host, targetPort: target.port, listenHost, listenPort, allowFrom };
}

/**
 * @typedef {object} RelayOptions
 * @property {string} targetHost
 * @property {number} targetPort
 * @property {string} listenHost
 * @property {number} listenPort  0 for any free port (tests)
 * @property {string} allowFrom  the one peer address served
 * @property {number} [maxConnections]
 * @property {number} [connectTimeoutMs]
 * @property {number} [idleTimeoutMs]
 * @property {number} [graceMs]
 * @property {(line: Record<string, unknown>) => void} [log]
 * @property {(options: { host: string, port: number, allowHalfOpen: boolean }) => import('node:stream').Duplex} [connect]  for tests
 * @property {() => number} [now]  the clock for the refused lines, in ms (tests)
 * @property {number} [refusedLogEveryMs]
 */

/**
 * @typedef {object} Relay
 * @property {number} port  the port it listens on
 * @property {() => number} open  pairs open now
 * @property {() => Record<string, number>} counters
 * @property {() => Promise<{ forced: number, counters: Record<string, number> }>} close  stops accepting, waits for the open pairs (the grace at most)
 * @property {net.Server} server  for tests
 */

/**
 * Listens and forwards each connection to the target, both ways, with backpressure.
 * Resolves once listening; rejects when it cannot listen.
 * @param {RelayOptions} options
 * @returns {Promise<Relay>}
 */
export function startRelay(options) {
  const {
    targetHost,
    targetPort,
    listenHost,
    listenPort,
    allowFrom,
    maxConnections = MAX_CONNECTIONS,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    graceMs = GRACE_MS,
    log = () => {},
    connect = (o) => net.connect(o),
    now = Date.now,
    refusedLogEveryMs = REFUSED_LOG_EVERY_MS,
  } = options;
  // never every interface, nor every peer, by default
  if (typeof listenHost !== 'string' || listenHost === '') return Promise.reject(new TypeError('listenHost must be set'));
  if (!oneAddress(allowFrom)) return Promise.reject(new TypeError('allowFrom must be one IP address'));
  const allowed = new net.BlockList();
  const allowedAddress = unmapped(allowFrom);
  allowed.addAddress(allowedAddress, /** @type {'ipv4' | 'ipv6'} */ (familyOf(allowedAddress)));
  /** The peer is allowFrom (a mapped IPv4 peer counts as its IPv4 address). @param {string | undefined} remote */
  const fromAllowed = (remote) => {
    const family = typeof remote === 'string' ? familyOf(remote) : null;
    return family !== null && allowed.check(/** @type {string} */ (remote), family);
  };
  /** @type {Set<{ cut: (reason: string) => void }>} */
  const pairs = new Set();
  const counters = { accepted: 0, refused: 0, failed: 0, cut: 0 };
  /** @type {null | (() => void)} */
  let onPairGone = null;
  let stopping = false;

  /** One accepted connection and its connection to the target. @param {net.Socket} client */
  function relay(client) {
    const upstream = connect({ host: targetHost, port: targetPort, allowHalfOpen: true });
    let connected = false;
    let cutDone = false;
    let open = 2;
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let lingerTimer;
    const pair = { cut };
    pairs.add(pair);
    const connectTimer = setTimeout(() => cut('connect-timeout'), connectTimeoutMs);

    /** Ends the pair at once: an error, a timeout or the end of the grace. A target never reached gets the client UNAVAILABLE. */
    function cut(reason, err) {
      if (cutDone) return;
      cutDone = true;
      clearTimeout(connectTimer);
      const unreachable = reason === 'connect' || reason === 'connect-timeout';
      if (unreachable) {
        counters.failed += 1;
        log({ ev: 'failed', reason, code: reason === 'connect' ? codeOf(err) : 'CONNECT_TIMEOUT' });
      } else {
        counters.cut += 1;
        log({ ev: 'cut', reason, ...(err ? { code: codeOf(err) } : {}) });
      }
      client.unpipe(upstream);
      upstream.unpipe(client);
      upstream.destroy();
      if (unreachable && !client.destroyed) {
        // the request is read and dropped, so the close does not reset the connection before the answer is read
        client.resume();
        client.end(UNAVAILABLE);
        lingerTimer = setTimeout(() => client.destroy(), UNAVAILABLE_LINGER_MS);
      } else {
        client.destroy();
      }
    }

    upstream.once('connect', () => {
      connected = true;
      clearTimeout(connectTimer);
      /** @type {net.Socket} */ (upstream).setNoDelay(true);
      /** @type {net.Socket} */ (upstream).setTimeout(idleTimeoutMs);
    });
    client.setNoDelay(true);
    client.setTimeout(idleTimeoutMs);
    client.on('timeout', () => cut('idle'));
    upstream.on('timeout', () => cut('idle'));
    client.on('error', (err) => cut('client-error', err));
    upstream.on('error', (err) => cut(connected ? 'target-error' : 'connect', err));

    const gone = () => {
      open -= 1;
      if (open > 0) return;
      clearTimeout(connectTimer);
      clearTimeout(lingerTimer);
      pairs.delete(pair);
      onPairGone?.();
    };
    // The client gone: so is the call, and the target sees it at once.
    client.on('close', () => {
      upstream.destroy();
      gone();
    });
    // The target gone: the client gets the bytes still pending, then an end.
    upstream.on('close', () => {
      client.end();
      gone();
    });

    // A half-close travels as an end, both ways.
    client.pipe(upstream);
    upstream.pipe(client);
  }

  /** Per reason: when its last line was written, and the refusals since. */
  /** @type {Map<string, { lastAt: number, count: number }>} */
  const refusals = new Map();
  /** One refusal: a line now if the reason's last one is a window old, else counted for the next. */
  function logRefused(reason) {
    const r = refusals.get(reason) ?? { lastAt: -Infinity, count: 0 };
    refusals.set(reason, r);
    r.count += 1;
    const t = now();
    if (t - r.lastAt < refusedLogEveryMs) return;
    log({ ev: 'refused', reason, count: r.count });
    r.lastAt = t;
    r.count = 0;
  }
  /** The refusals not yet in a line, at stop. */
  function flushRefused() {
    for (const [reason, r] of refusals) {
      if (r.count > 0) log({ ev: 'refused', reason, count: r.count });
      r.count = 0;
    }
  }

  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const remote = client.remoteAddress;
    // no address: the peer reset before it was accepted
    const reason = remote === undefined ? 'no-peer' : !fromAllowed(remote) ? 'peer' : stopping ? 'stopping' : pairs.size >= maxConnections ? 'cap' : null;
    if (reason) {
      counters.refused += 1;
      logRefused(reason);
      client.on('error', () => {});
      client.destroy();
      return;
    }
    counters.accepted += 1;
    relay(client);
  });

  /** @type {Promise<{ forced: number, counters: Record<string, number> }> | null} */
  let closing = null;
  function close() {
    if (closing) return closing;
    stopping = true;
    closing = new Promise((done) => {
      let forced = 0;
      let serverClosed = false;
      const check = () => {
        if (!serverClosed || pairs.size > 0) return;
        clearTimeout(graceTimer);
        onPairGone = null;
        flushRefused();
        done({ forced, counters: { ...counters } });
      };
      const graceTimer = setTimeout(() => {
        forced = pairs.size;
        for (const pair of [...pairs]) pair.cut('grace');
      }, graceMs);
      onPairGone = check;
      server.close(() => {
        serverClosed = true;
        check();
      });
    });
    return closing;
  }

  return new Promise((started, failed) => {
    server.once('error', failed);
    server.listen({ port: listenPort, host: listenHost }, () => {
      server.off('error', failed);
      server.on('error', (err) => log({ ev: 'server-error', code: codeOf(err) }));
      const address = server.address();
      started({
        port: typeof address === 'object' && address ? address.port : listenPort,
        open: () => pairs.size,
        counters: () => ({ ...counters }),
        close,
        server,
      });
    });
  });
}

const writeLine = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

/**
 * The process: config, the relay, and on the signal a drain. Resolves to the exit code.
 * @param {{ env?: Record<string, string | undefined>, signal: AbortSignal, log?: (line: Record<string, unknown>) => void,
 *   relay?: Partial<RelayOptions> }} deps  relay: option overrides, for tests
 */
export async function main({ env = process.env, signal, log = writeLine, relay: overrides = {} }) {
  const cfg = readConfig(env);
  const opts = { maxConnections: MAX_CONNECTIONS, connectTimeoutMs: CONNECT_TIMEOUT_MS, idleTimeoutMs: IDLE_TIMEOUT_MS, graceMs: GRACE_MS, ...overrides };
  let relay;
  try {
    relay = await startRelay({ ...cfg, ...opts, log });
  } catch (err) {
    log({ ev: 'listen-failed', code: codeOf(err) });
    return 1;
  }
  log({ ev: 'started', maxConnections: opts.maxConnections, connectTimeoutMs: opts.connectTimeoutMs, idleTimeoutMs: opts.idleTimeoutMs, graceMs: opts.graceMs });
  if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
  log({ ev: 'stopping', open: relay.open() });
  const { forced, counters } = await relay.close();
  log({ ev: 'stopped', forced, counters });
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const ev of ['unhandledRejection', 'uncaughtException']) {
    process.on(ev, (err) => {
      process.stderr.write(`relay: failed (${err?.name ?? 'unknown'})\n`);
      process.exit(1);
    });
  }
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => ac.abort());
  main({ signal: ac.signal }).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof RelayConfigError ? err.message : `relay: failed (${err?.name ?? 'unknown'})`}\n`);
      process.exit(1);
    },
  );
}
