// The box relay (harness/relay/main.js), offline: its config, and forwarding against local servers on 127.0.0.1
// (as a target in tests only; the config refuses it), with short timeouts given in its options, and the box
// client's transport through it. Nothing leaves this machine.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { Duplex } from 'node:stream';
import {
  allowedTarget, DEFAULT_LISTEN_PORT, GRACE_MS, IDLE_TIMEOUT_MS, main, parseTarget, readConfig, RelayConfigError, startRelay, UNAVAILABLE,
  UNAVAILABLE_LINGER_MS, REFUSED_LOG_EVERY_MS,
} from '../../harness/relay/main.js';
import { KINDS } from '../../harness/box/settings.js';
import { send } from '../../harness/box/transport.js';

const LOCAL = '127.0.0.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f() && Date.now() < end) await sleep(10);
  assert.ok(f(), 'condition not reached');
};

/** An echo server: each byte back, and an end after the client's end. */
async function echoServer() {
  const sockets = new Set();
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    sockets.add(s);
    s.on('error', () => {});
    s.on('close', () => sockets.delete(s));
    s.pipe(s);
  });
  await new Promise((r) => server.listen(0, LOCAL, r));
  return {
    port: server.address().port,
    sockets,
    close: () => new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(r);
    }),
  };
}

/** A port nothing listens on. */
async function closedPort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, LOCAL, r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** A client to the relay, with what it received and how it ended. */
function client(port) {
  const s = net.connect({ host: LOCAL, port });
  const state = { socket: s, chunks: [], ended: false, closed: false, error: null };
  s.on('data', (c) => state.chunks.push(c));
  s.on('end', () => { state.ended = true; });
  s.on('error', (err) => { state.error = err; });
  s.on('close', () => { state.closed = true; });
  state.received = () => Buffer.concat(state.chunks);
  state.connected = () => new Promise((r, j) => { s.once('connect', r); s.once('error', j); });
  return state;
}

/** One round trip: the bytes come back. */
async function roundTrip(c, text) {
  const before = c.received().length;
  c.socket.write(text);
  await until(() => c.received().length >= before + text.length);
  assert.equal(c.received().subarray(before).toString(), text);
}

const relays = [];
const echoes = [];
after(async () => {
  for (const r of relays) await r.close();
  for (const e of echoes) await e.close();
});

/** A relay on 127.0.0.1, any free port, a short grace unless given. */
async function start(options) {
  const relay = await startRelay({ listenPort: 0, listenHost: LOCAL, allowFrom: LOCAL, graceMs: 2000, ...options });
  relays.push(relay);
  return relay;
}

async function setup(options = {}) {
  const echo = await echoServer();
  echoes.push(echo);
  const lines = [];
  const relay = await start({ targetHost: LOCAL, targetPort: echo.port, log: (l) => lines.push(l), ...options });
  return { echo, relay, lines };
}

/** No log line names an address or a port. */
function assertNoAddress(lines, port) {
  for (const line of lines) {
    const text = JSON.stringify(line);
    assert.ok(!text.includes(LOCAL), text);
    for (const [k, v] of Object.entries(line)) {
      assert.ok(!/host|addr|port|target|peer/i.test(k), `${k} in ${text}`);
      assert.notEqual(v, port, text);
    }
  }
}

// --- config ----------------------------------------------------------------------------------------

const ENV = Object.freeze({ OTTIS_RELAY_TARGET: 'host.docker.internal:8081', OTTIS_RELAY_LISTEN_HOST: '172.30.2.10', OTTIS_RELAY_ALLOW_FROM: '172.30.2.11' });

test('readConfig: this host by the runtime’s name, or a Tailscale address; the listen host given, the port 8081 by default', () => {
  assert.deepEqual(readConfig(ENV), { targetHost: 'host.docker.internal', targetPort: 8081, listenHost: '172.30.2.10', listenPort: 8081, allowFrom: '172.30.2.11' });
  assert.equal(DEFAULT_LISTEN_PORT, 8081);
  for (const [value, host, port] of [
    ['host.containers.internal:8081', 'host.containers.internal', 8081],
    ['100.64.0.1:1', '100.64.0.1', 1],
    ['100.127.0.1:65535', '100.127.0.1', 65535],
    ['[fd7a:115c:a1e0::1]:8081', 'fd7a:115c:a1e0::1', 8081],
    ['[fd7a:115c:a1e0:ab12::5]:443', 'fd7a:115c:a1e0:ab12::5', 443],
  ]) assert.deepEqual(readConfig({ ...ENV, OTTIS_RELAY_TARGET: value }), { targetHost: host, targetPort: port, listenHost: '172.30.2.10', listenPort: 8081, allowFrom: '172.30.2.11' }, value);
  for (const host of ['127.0.0.1', '::1', 'fd00::5', '172.30.2.10']) assert.equal(readConfig({ ...ENV, OTTIS_RELAY_LISTEN_HOST: host }).listenHost, host);
  assert.equal(readConfig({ ...ENV, OTTIS_RELAY_LISTEN_PORT: '9000' }).listenPort, 9000);
  for (const host of ['127.0.0.1', '::1', 'fd00::5', '::ffff:172.30.2.11']) assert.equal(readConfig({ ...ENV, OTTIS_RELAY_ALLOW_FROM: host }).allowFrom, host);
  assert.deepEqual(parseTarget('[::1]:80'), { host: '::1', port: 80 }, 'split, and refused by allowedTarget');
  assert.equal(allowedTarget('::1'), false);
});

test('readConfig refuses any other target, loopback and the LAN included; its errors name the variable, never the value', () => {
  const bad = [
    undefined, '', 'fakebox', 'fakebox:8081', 'fakebox.example.test:8081', 'box.fake.ts.net:8081',
    'localhost:8081', '127.0.0.1:8081', '127.1.2.3:8081', '0.0.0.0:8081', '[::1]:8081', '[::]:8081', '[::ffff:100.64.0.1]:8081',
    '[::ffff:127.0.0.1]:8081', '100.128.0.1:8081', '100.63.0.1:8081', '192.168.0.1:8081', '10.0.0.1:8081', '172.17.0.1:8081',
    '169.254.0.1:8081', '[fd7a:115c:a1e1::1]:8081', '[fe80::1]:8081', '[fd7a:115c:a1e0::1%eth0]:8081', 'fd7a:115c:a1e0::1:8081',
    'HOST.DOCKER.INTERNAL:8081', 'host.docker.internal.:8081', 'xhost.docker.internal:8081', 'host.docker.internal',
    'host.docker.internal:', 'host.docker.internal:0', 'host.docker.internal:65536', 'host.docker.internal:080',
    'host.docker.internal:80a', 'http://host.docker.internal:8081', 'host.docker.internal:8081/v1', 'user@host.docker.internal:8081',
    ' host.docker.internal:8081', 'host.docker.internal:8081 ', '[100.64.0.1]:8081', '[fd7a:115c:a1e0::1]', '[fd7a:115c:a1e0::1]8081',
  ];
  const messages = new Set();
  for (const value of bad) {
    assert.throws(() => readConfig({ ...ENV, OTTIS_RELAY_TARGET: value }), (err) => {
      assert.ok(err instanceof RelayConfigError);
      assert.match(err.message, /^OTTIS_RELAY_TARGET must be host:port, /);
      messages.add(err.message);
      return true;
    }, String(value));
  }
  // one fixed text for every value: none is said back
  assert.equal(messages.size, 1);
  assert.ok(![...messages][0].includes('fakebox'));
  for (const value of [undefined, '', '0.0.0.0', '::', '0:0:0:0:0:0:0:0', '::ffff:0.0.0.0', 'localhost', 'ottis-box-relay', '172.30.2.10:8081', '[::1]', 'fe80::1%eth0', '*']) {
    assert.throws(() => readConfig({ ...ENV, OTTIS_RELAY_LISTEN_HOST: value }), (err) => {
      assert.ok(err instanceof RelayConfigError);
      assert.equal(err.message, 'OTTIS_RELAY_LISTEN_HOST must be one IP address of the container, not 0.0.0.0 or ::');
      return true;
    }, String(value));
  }
  for (const value of [undefined, '', '0.0.0.0', '::', '172.30.2.0/24', 'ottis-loop', '172.30.2.11,172.30.2.12', 'fe80::1%eth0', '*']) {
    assert.throws(() => readConfig({ ...ENV, OTTIS_RELAY_ALLOW_FROM: value }), (err) => {
      assert.ok(err instanceof RelayConfigError);
      assert.equal(err.message, 'OTTIS_RELAY_ALLOW_FROM must be one IP address, the loop\'s, not 0.0.0.0 or ::');
      return true;
    }, String(value));
  }
  for (const value of ['0', '65536', 'eighty', '80 ', '-1', '8081x']) {
    assert.throws(() => readConfig({ ...ENV, OTTIS_RELAY_LISTEN_PORT: value }), (err) => {
      assert.ok(err instanceof RelayConfigError);
      assert.equal(err.message, 'OTTIS_RELAY_LISTEN_PORT must be a port, 1 to 65535');
      return true;
    }, value);
  }
});

test('startRelay never listens on every interface, nor serves every peer, by default', async () => {
  await assert.rejects(startRelay({ targetHost: LOCAL, targetPort: 1, listenPort: 0, allowFrom: LOCAL }), TypeError);
  for (const allowFrom of [undefined, '', '0.0.0.0', '::']) {
    await assert.rejects(startRelay({ targetHost: LOCAL, targetPort: 1, listenHost: LOCAL, listenPort: 0, allowFrom }), TypeError, String(allowFrom));
  }
});

test('a peer other than allowFrom is dropped at once, counted and logged without its address', async () => {
  const { echo, relay, lines } = await setup({ allowFrom: '127.0.0.2' });
  const c = client(relay.port);
  await until(() => c.closed);
  assert.equal(c.received().length, 0);
  assert.equal(echo.sockets.size, 0, 'no connection to the target');
  assert.deepEqual(lines, [{ ev: 'refused', reason: 'peer', count: 1 }]);
  assert.deepEqual(relay.counters(), { accepted: 0, refused: 1, failed: 0, cut: 0 });
  assertNoAddress(lines, echo.port);
});

test('a peer with no address (reset before it was accepted) is refused as no-peer', async () => {
  const { echo, relay, lines } = await setup();
  const early = new net.Socket();
  relay.server.emit('connection', early);
  assert.ok(early.destroyed);
  assert.equal(echo.sockets.size, 0);
  assert.deepEqual(lines, [{ ev: 'refused', reason: 'no-peer', count: 1 }]);
  assert.deepEqual(relay.counters(), { accepted: 0, refused: 1, failed: 0, cut: 0 });
});

test('refused lines: at most one per reason per minute, with the count since the last; the rest at stop', async () => {
  assert.equal(REFUSED_LOG_EVERY_MS, 60_000);
  let clock = 0;
  const { relay, lines } = await setup({ now: () => clock, maxConnections: 1 });
  const refuse = (n) => { for (let i = 0; i < n; i++) relay.server.emit('connection', new net.Socket()); };
  refuse(3);
  assert.deepEqual(lines, [{ ev: 'refused', reason: 'no-peer', count: 1 }], 'the first at once, the next two held');
  clock = 30_000;
  refuse(2);
  assert.equal(lines.length, 1, 'still inside the minute');
  clock = 60_000;
  refuse(1);
  assert.deepEqual(lines[1], { ev: 'refused', reason: 'no-peer', count: 5 });
  clock = 60_500;
  refuse(1);
  // another reason has its own minute: the one slot taken, a second client is refused for the cap at once
  const other = client(relay.port);
  await roundTrip(other, 'slot');
  const over = client(relay.port);
  await until(() => over.closed);
  assert.deepEqual(lines.slice(2), [{ ev: 'refused', reason: 'cap', count: 1 }]);
  other.socket.destroy();
  await until(() => relay.open() === 0);
  await relay.close();
  assert.deepEqual(lines.slice(3), [{ ev: 'refused', reason: 'no-peer', count: 1 }], 'the held one, at stop');
  assert.equal(relay.counters().refused, 8, 'every refusal counted: 7 no-peer, 1 cap');
});

test('allowFrom as an IPv4-mapped IPv6 address serves that IPv4 peer', async () => {
  const { relay, lines } = await setup({ allowFrom: '::ffff:127.0.0.1' });
  const c = client(relay.port);
  await roundTrip(c, 'mapped');
  c.socket.end();
  await until(() => relay.open() === 0);
  assert.deepEqual(lines, []);
});

test('the idle timeout outlasts the box client’s longest exchange, and the grace lets one finish', () => {
  const longest = Math.max(...Object.values(KINDS).map((k) => k.timeoutMs));
  assert.ok(IDLE_TIMEOUT_MS > longest, `${IDLE_TIMEOUT_MS} > ${longest}`);
  assert.ok(GRACE_MS > longest, `${GRACE_MS} > ${longest}`);
});

// --- forwarding ------------------------------------------------------------------------------------

test('bytes go both ways, a large payload included, and a half-close reaches the target', async () => {
  const { echo, relay, lines } = await setup();
  const c = client(relay.port);
  await c.connected();
  await roundTrip(c, 'ping');
  // larger than every socket buffer: only flows with backpressure on both legs
  const big = randomBytes(4 * 1024 * 1024);
  c.socket.write(big);
  c.socket.end();
  await until(() => c.ended, 15000);
  assert.ok(c.received().subarray(4).equals(big), 'the payload came back intact');
  await until(() => c.closed && relay.open() === 0 && echo.sockets.size === 0);
  assert.deepEqual(relay.counters(), { accepted: 1, refused: 0, failed: 0, cut: 0 });
  assertNoAddress(lines, echo.port);
});

test('the target closing first ends the client after the bytes it sent', async () => {
  const lines = [];
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.end('bye');
  });
  await new Promise((r) => server.listen(0, LOCAL, r));
  const relay = await start({ targetHost: LOCAL, targetPort: server.address().port, log: (l) => lines.push(l) });
  const c = client(relay.port);
  await until(() => c.ended);
  assert.equal(c.received().toString(), 'bye');
  c.socket.end();
  await until(() => c.closed && relay.open() === 0);
  await new Promise((r) => server.close(r));
  assert.deepEqual(lines, []);
});

test('the target down: the client gets a 503 and an end, the failure is logged with its code only', { timeout: 30000 }, async () => {
  const port = await closedPort();
  const lines = [];
  const relay = await start({ targetHost: LOCAL, targetPort: port, connectTimeoutMs: 20000, log: (l) => lines.push(l) });
  const c = client(relay.port);
  await until(() => c.closed, 20000);
  assert.equal(c.received().toString(), UNAVAILABLE);
  assert.equal(c.error, null, 'closed, not reset');
  assert.deepEqual(lines, [{ ev: 'failed', reason: 'connect', code: 'ECONNREFUSED' }]);
  assert.equal(relay.open(), 0);
  assert.equal(relay.counters().failed, 1);
  assertNoAddress(lines, port);
});

test('a target that never answers the connect: a 503 after the connect timeout', async () => {
  const lines = [];
  let stalled;
  const relay = await start({
    targetHost: 'box.fake', targetPort: 8081, connectTimeoutMs: 100, log: (l) => lines.push(l),
    // never connects, never takes a byte
    connect: () => { stalled = new Duplex({ read() {}, write() {} }); return stalled; },
  });
  const c = client(relay.port);
  await c.connected();
  c.socket.write('x');
  await until(() => c.closed);
  assert.equal(c.received().toString(), UNAVAILABLE);
  assert.ok(stalled.destroyed);
  assert.deepEqual(lines, [{ ev: 'failed', reason: 'connect-timeout', code: 'CONNECT_TIMEOUT' }]);
  await until(() => relay.open() === 0);
});

test('over the cap, a new connection is closed at once; a freed slot takes the next one', async () => {
  const { relay, lines } = await setup({ maxConnections: 2 });
  const a = client(relay.port);
  const b = client(relay.port);
  await roundTrip(a, 'a');
  await roundTrip(b, 'b');
  const extra = client(relay.port);
  await until(() => extra.closed);
  assert.equal(extra.received().length, 0);
  assert.deepEqual(lines, [{ ev: 'refused', reason: 'cap', count: 1 }]);
  a.socket.end();
  await until(() => relay.open() === 1);
  const next = client(relay.port);
  await roundTrip(next, 'next');
  b.socket.destroy();
  next.socket.destroy();
  await until(() => relay.open() === 0);
  assert.equal(relay.counters().refused, 1);
});

test('silence past the idle timeout closes both sides; traffic keeps a pair open', async () => {
  const { echo, relay, lines } = await setup({ idleTimeoutMs: 300 });
  const busy = client(relay.port);
  const quiet = client(relay.port);
  await roundTrip(busy, 'x');
  await roundTrip(quiet, 'y');
  for (let i = 0; i < 8; i++) {
    await sleep(100);
    await roundTrip(busy, 'z');
  }
  assert.equal(busy.closed, false, 'the busy pair is open after 800 ms');
  assert.equal(quiet.closed, true, 'the quiet pair was closed');
  assert.ok(lines.some((l) => l.ev === 'cut' && l.reason === 'idle'));
  await until(() => busy.closed);
  await until(() => relay.open() === 0 && echo.sockets.size === 0);
});

test('close: stops accepting, lets an open pair finish, then resolves', { timeout: 30000 }, async () => {
  const { relay, lines } = await setup({ graceMs: 20000 });
  const c = client(relay.port);
  await roundTrip(c, 'before');
  let result = null;
  const closing = relay.close().then((r) => { result = r; });
  const late = client(relay.port);
  await until(() => late.closed, 20000);
  assert.equal(late.received().length, 0, 'no new pair after close');
  await roundTrip(c, 'during');
  assert.equal(result, null, 'still waiting for the open pair');
  c.socket.end();
  await closing;
  assert.equal(result.forced, 0);
  assert.equal(result.counters.accepted, 1);
  assert.ok(!lines.some((l) => l.ev === 'cut'));
});

test('close: a pair still open at the end of the grace is cut', async () => {
  const { relay, lines } = await setup({ graceMs: 150 });
  const c = client(relay.port);
  await roundTrip(c, 'held');
  const t0 = Date.now();
  const result = await relay.close();
  assert.ok(Date.now() - t0 >= 100);
  assert.equal(result.forced, 1);
  await until(() => c.closed);
  assert.deepEqual(lines, [{ ev: 'cut', reason: 'grace' }]);
});

test('main: listens on its port, drains on the signal, resolves to 0; logs no address', { timeout: 30000 }, async () => {
  const echo = await echoServer();
  echoes.push(echo);
  const port = await closedPort();
  const lines = [];
  const ac = new AbortController();
  const done = main({
    env: { ...ENV, OTTIS_RELAY_LISTEN_HOST: LOCAL, OTTIS_RELAY_ALLOW_FROM: LOCAL, OTTIS_RELAY_LISTEN_PORT: String(port) },
    signal: ac.signal,
    log: (l) => lines.push(l),
    // the config refuses a loopback target: the test points the relay at the echo server itself
    relay: { targetHost: LOCAL, targetPort: echo.port, graceMs: 5000 },
  });
  await until(() => lines.some((l) => l.ev === 'started'));
  const c = client(port);
  await roundTrip(c, 'via main');
  ac.abort();
  await until(() => lines.some((l) => l.ev === 'stopping'));
  c.socket.end();
  assert.equal(await done, 0);
  assert.deepEqual(lines.map((l) => l.ev), ['started', 'stopping', 'stopped']);
  assert.equal(lines[1].open, 1);
  assert.equal(lines[2].forced, 0);
  assertNoAddress(lines, echo.port);
});

test('main: a port already in use ends with 1 and the error code', async () => {
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, LOCAL, r));
  const lines = [];
  const code = await main({
    env: { ...ENV, OTTIS_RELAY_LISTEN_HOST: LOCAL, OTTIS_RELAY_ALLOW_FROM: LOCAL, OTTIS_RELAY_LISTEN_PORT: String(busy.address().port) },
    signal: new AbortController().signal,
    log: (l) => lines.push(l),
  });
  await new Promise((r) => busy.close(r));
  assert.equal(code, 1);
  assert.deepEqual(lines, [{ ev: 'listen-failed', code: 'EADDRINUSE' }]);
});

test('main: a bad config throws before listening', async () => {
  await assert.rejects(main({ env: {}, signal: new AbortController().signal, log: () => {} }), RelayConfigError);
});

// --- the box client's transport through the relay ----------------------------------------------------

const viaRelay = (relay) => [Object.freeze({ label: 'lan', protocol: 'http:', hostname: LOCAL, port: relay.port })];
const exchange = (method, body) => ({
  method,
  path: method === 'GET' ? '/health' : '/v1/messages',
  headers: { 'content-type': 'application/json', 'x-api-key': 'fake-box-key' },
  ...(body === undefined ? {} : { body }),
  timeoutMs: 10_000,
  connectTimeoutMs: 5_000,
  maxBytes: 64 * 1024,
});

test('the box client through the relay, target down: an HTTP 503 answer, not a broken connection', { timeout: 30000 }, async () => {
  const lines = [];
  const relay = await start({ targetHost: LOCAL, targetPort: await closedPort(), connectTimeoutMs: 20000, log: (l) => lines.push(l) });
  // a body as large as the client sends: read and dropped, so the answer is not lost to a reset
  const body = JSON.stringify({ messages: [{ role: 'user', content: 'x'.repeat(239_000) }] });
  for (const [method, sent] of [['GET', undefined], ['POST', body]]) {
    const r = await send(viaRelay(relay), exchange(method, sent));
    assert.deepEqual(r, { ok: true, status: 503, text: '', address: 'lan', fallback: false }, method);
    // the request was read to its end, so the client's close ends the pair, well before UNAVAILABLE_LINGER_MS
    await until(() => relay.open() === 0, UNAVAILABLE_LINGER_MS / 2);
  }
  assert.deepEqual(relay.counters(), { accepted: 2, refused: 0, failed: 2, cut: 0 });
  assert.deepEqual(lines, [
    { ev: 'failed', reason: 'connect', code: 'ECONNREFUSED' },
    { ev: 'failed', reason: 'connect', code: 'ECONNREFUSED' },
  ]);
});

test('the box client through the relay, target silent at connect: a 503 after the connect timeout', async () => {
  const lines = [];
  const relay = await start({
    targetHost: 'box.fake', targetPort: 8081, connectTimeoutMs: 100, log: (l) => lines.push(l),
    connect: () => new Duplex({ read() {}, write() {} }),
  });
  const r = await send(viaRelay(relay), exchange('POST', '{"messages":[]}'));
  assert.deepEqual(r, { ok: true, status: 503, text: '', address: 'lan', fallback: false });
  assert.deepEqual(lines, [{ ev: 'failed', reason: 'connect-timeout', code: 'CONNECT_TIMEOUT' }]);
  await until(() => relay.open() === 0);
});

test('the box client through the relay, target up: its answer, unchanged', async () => {
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.once('data', () => s.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 15\r\nConnection: close\r\n\r\n{"status":"ok"}'));
  });
  await new Promise((r) => server.listen(0, LOCAL, r));
  const relay = await start({ targetHost: LOCAL, targetPort: server.address().port });
  const r = await send(viaRelay(relay), exchange('GET'));
  assert.deepEqual(r, { ok: true, status: 200, text: '{"status":"ok"}', address: 'lan', fallback: false });
  await until(() => relay.open() === 0);
  await new Promise((r2) => server.close(r2));
});

// --- a client that gives up --------------------------------------------------------------------------

/** A target that reads and never answers, as the model server while it generates; it notes each socket's end and close. */
async function silentTarget({ closeOnEnd = false } = {}) {
  const sockets = [];
  const server = net.createServer({ allowHalfOpen: true }, (s) => {
    const rec = { socket: s, bytes: 0, ended: false, closed: false };
    sockets.push(rec);
    s.on('data', (c) => { rec.bytes += c.length; });
    s.on('end', () => {
      rec.ended = true;
      if (closeOnEnd) s.destroy();
    });
    s.on('error', () => {});
    s.on('close', () => { rec.closed = true; });
  });
  await new Promise((r) => server.listen(0, LOCAL, r));
  return {
    port: server.address().port,
    sockets,
    close: () => new Promise((r) => {
      for (const { socket } of sockets) socket.destroy();
      server.close(r);
    }),
  };
}

test('a client reset mid-call: the relay drops the target’s connection at once', async () => {
  const target = await silentTarget();
  echoes.push(target);
  const lines = [];
  const relay = await start({ targetHost: LOCAL, targetPort: target.port, idleTimeoutMs: 20_000, log: (l) => lines.push(l) });
  const c = client(relay.port);
  c.socket.write('POST /v1/messages HTTP/1.1\r\n\r\n');
  await until(() => target.sockets[0]?.bytes > 0);
  c.socket.resetAndDestroy();
  // the target (half-open by choice) sees the relay's side end
  await until(() => target.sockets[0].ended, 2000);
  await until(() => relay.open() === 0, 2000);
  assert.deepEqual(lines, [{ ev: 'cut', reason: 'client-error', code: 'ECONNRESET' }]);
});

test('a client that closes mid-call: the target sees the end at once, and the pair is gone when it hangs up', async () => {
  const target = await silentTarget({ closeOnEnd: true });
  echoes.push(target);
  const lines = [];
  const relay = await start({ targetHost: LOCAL, targetPort: target.port, idleTimeoutMs: 20_000, log: (l) => lines.push(l) });
  const c = client(relay.port);
  c.socket.write('POST /v1/messages HTTP/1.1\r\n\r\n');
  await until(() => target.sockets[0]?.bytes > 0);
  c.socket.destroy();
  await until(() => target.sockets[0].ended && target.sockets[0].closed, 2000);
  await until(() => relay.open() === 0, 2000);
  assert.deepEqual(lines, []);
});

test('a client gone while the target still answers: the next bytes find it gone, and the target’s connection is destroyed', async () => {
  const target = await silentTarget();
  echoes.push(target);
  const relay = await start({ targetHost: LOCAL, targetPort: target.port, idleTimeoutMs: 20_000 });
  const c = client(relay.port);
  c.socket.write('POST /v1/messages HTTP/1.1\r\n\r\n');
  await until(() => target.sockets[0]?.bytes > 0);
  c.socket.destroy();
  await until(() => target.sockets[0].ended, 2000);
  // the target keeps writing, as a streamed answer would
  const t = target.sockets[0];
  const timer = setInterval(() => { if (!t.closed) t.socket.write('data: x\n\n'); }, 20);
  try {
    await until(() => t.closed, 3000);
    await until(() => relay.open() === 0, 2000);
  } finally {
    clearInterval(timer);
  }
});
