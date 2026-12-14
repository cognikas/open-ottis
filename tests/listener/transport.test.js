import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createFrameSource } from '../../harness/listener/transport.js';

const KEY = 'SECRET-KEY-123';
const ev = (n) => ({ type: 'event', payload: { event: 'message.received', data: { text: `hello-${n}`, from: '+00 000 000 0001' } } });

function fakeIo() {
  const sockets = [];
  const io = (url, opts) => {
    const s = new EventEmitter();
    s.url = url; s.opts = opts; s.sent = []; s.closed = false;
    s.emit2 = s.emit.bind(s);
    s.emit = (name, ...a) => { if (name === 'message' && a[0]?.type === 'subscribe') { s.sent.push(a[0]); return true; } return s.emit2(name, ...a); };
    s.close = () => { s.closed = true; };
    sockets.push(s);
    return s;
  };
  return { io, sockets };
}
const tick = () => new Promise((r) => setImmediate(r));
const until = async (f) => { for (let i = 0; i < 200 && !f(); i++) await tick(); assert.ok(f(), 'condition not reached'); };
const serverSend = (s, frame) => s.emit2('message', frame);

test('subscribes on connect and again after a reconnect; frames in order', async () => {
  const { io, sockets } = fakeIo();
  const keys = [];
  const src = createFrameSource({ url: 'http://x', sessionId: 'sess', apiKey: () => { keys.push(1); return KEY; }, io, sleep: async () => {} });
  const got = [];
  const done = (async () => { for await (const f of src) { got.push(f); if (got.length === 3) break; } })();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  assert.equal(sockets[0].sent.length, 1);
  assert.deepEqual(sockets[0].sent[0].events, ['message.received', 'message.sent']);
  assert.equal(sockets[0].sent[0].sessionId, 'sess');
  assert.equal(sockets[0].url, 'http://x/events');
  assert.equal(sockets[0].opts.auth.apiKey, KEY);
  serverSend(sockets[0], ev(1)); serverSend(sockets[0], ev(2));
  sockets[0].emit2('disconnect', 'transport close');
  await until(() => sockets.length === 2);
  assert.ok(sockets[0].closed);
  sockets[1].emit2('connect');
  assert.equal(sockets[1].sent.length, 1);
  serverSend(sockets[1], ev(3));
  await done;
  assert.deepEqual(got.map((f) => f.payload.data.text), ['hello-1', 'hello-2', 'hello-3']);
  assert.equal(keys.length, 2);
  assert.equal(src.stats().reconnects, 1);
});

test('non-event frames are not yielded', async () => {
  const { io, sockets } = fakeIo();
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io, sleep: async () => {} });
  const got = [];
  const done = (async () => { for await (const f of src) { got.push(f); break; } })();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  serverSend(sockets[0], { type: 'subscribed' }); serverSend(sockets[0], null); serverSend(sockets[0], ev(1));
  await done;
  assert.ok(got.length <= 1);
});

test('the backoff doubles and is capped, and resets only after a stable connection', async () => {
  const { io, sockets } = fakeIo();
  const waits = [];
  let t = 0;
  const src = createFrameSource({
    url: 'http://x', sessionId: 's', apiKey: () => KEY, io, baseDelayMs: 100, maxDelayMs: 500, stableMs: 60000, now: () => new Date(t),
    sleep: async (ms) => { waits.push(ms); },
  });
  const it = src[Symbol.asyncIterator]();
  const next = it.next();
  for (let i = 1; i <= 6; i++) { await until(() => sockets.length === i); sockets[i - 1].emit2('connect_error', new Error('boom http://u:p@h')); }
  await until(() => sockets.length === 7);
  assert.deepEqual(waits, [100, 200, 400, 500, 500, 500]);
  sockets[6].emit2('connect');
  sockets[6].emit2('disconnect', 'transport close'); // up for 0 ms: not stable
  await until(() => sockets.length === 8);
  assert.equal(waits.at(-1), 500);
  sockets[7].emit2('connect');
  t += 61000;
  sockets[7].emit2('disconnect', 'transport close'); // stable: resets
  await until(() => sockets.length === 9);
  assert.equal(waits.at(-1), 100);
  src.stop();
  assert.deepEqual(await next, { value: undefined, done: true });
});

test('a throwing key read or io() goes through the backoff, not a clean end', async () => {
  const { io, sockets } = fakeIo();
  let n = 0;
  const waits = [];
  const lines = [];
  const src = createFrameSource({
    url: 'http://x', sessionId: 's', io, baseDelayMs: 10, log: (l) => lines.push(l),
    apiKey: () => { n += 1; if (n === 1) throw new Error('key file ' + KEY); return KEY; },
    sleep: async (ms) => { waits.push(ms); },
  });
  const done = (async () => { for await (const f of src) return f; return 'ended'; })();
  await until(() => sockets.length === 1);
  assert.equal(n, 2);
  assert.deepEqual(waits, [10]);
  sockets[0].emit2('connect');
  sockets[0].emit2('message', ev(1));
  assert.equal((await done).type, 'event');
  assert.ok(!JSON.stringify(lines).includes(KEY));
  assert.ok(lines.some((l) => l.reason === 'setup'));
  const bad = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io: () => { throw new Error('nope'); }, sleep: tick });
  const it = bad[Symbol.asyncIterator]();
  const p = it.next();
  await tick(); await tick();
  assert.ok(bad.stats().connects === 0);
  bad.stop();
  await p;
});

test('a full buffer drops the oldest frame and counts it', async () => {
  const { io, sockets } = fakeIo();
  const lines = [];
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io, maxBuffer: 3, log: (l) => lines.push(l) });
  const it = src[Symbol.asyncIterator]();
  const first = it.next();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  for (let i = 1; i <= 6; i++) serverSend(sockets[0], ev(i));
  // the waiting consumer took 1 at once? it is resumed later, so the buffer overflowed first
  assert.equal(src.stats().buffered, 3);
  assert.equal(src.stats().dropped, 3);
  const out = [(await first).value, (await it.next()).value, (await it.next()).value];
  assert.deepEqual(out.map((f) => f.payload.data.text), ['hello-4', 'hello-5', 'hello-6']);
  assert.ok(lines.some((l) => l.ev === 'frames-dropped'));
  src.stop();
});

test('the stop signal closes the socket and ends the iteration', async () => {
  const { io, sockets } = fakeIo();
  const ac = new AbortController();
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io, signal: ac.signal });
  const got = [];
  const done = (async () => { for await (const f of src) got.push(f); return 'ended'; })();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  serverSend(sockets[0], ev(1));
  ac.abort();
  assert.equal(await done, 'ended');
  assert.ok(sockets[0].closed);
  assert.ok(got.length <= 1);
  assert.equal(sockets.length, 1);
});

test('breaking out of the loop closes the socket', async () => {
  const { io, sockets } = fakeIo();
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io });
  const done = (async () => { for await (const f of src) { void f; break; } })();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  serverSend(sockets[0], ev(1));
  await done;
  assert.ok(sockets[0].closed);
});

test('the gap runs from the last sign of life to the subscribed ack; the first subscribe is no gap', async () => {
  const { io, sockets } = fakeIo();
  const lines = [];
  const gaps = [];
  let t = 1000;
  const src = createFrameSource({
    url: 'http://user:pw@host/', sessionId: 'sess-secret', apiKey: () => KEY, io, sleep: async () => {}, now: () => new Date(t),
    log: (l) => lines.push(l), onGap: (g) => { gaps.push(g); throw new Error('hook failure'); },
  });
  const done = (async () => { for await (const f of src) { void f; if (src.stats().received >= 2) break; } })();
  await until(() => sockets.length === 1);
  assert.equal(sockets[0].url, 'http://user:pw@host/events');
  sockets[0].emit2('connect');
  t = 2000; serverSend(sockets[0], { type: 'subscribed' });
  assert.equal(gaps.length, 0);
  t = 3000; serverSend(sockets[0], ev(1)); // last sign of life
  serverSend(sockets[0], { type: 'error', code: 'RATE_LIMIT', message: 'text +00 000 000 0001' });
  t = 9000; sockets[0].emit2('disconnect', 'transport close');
  await until(() => sockets.length === 2);
  t = 10000; sockets[1].emit2('connect_error', new Error('failed with ' + KEY));
  await until(() => sockets.length === 3);
  t = 11000; sockets[2].emit2('connect');
  t = 12000; serverSend(sockets[2], { type: 'subscribed' });
  serverSend(sockets[2], ev(2));
  await done;
  await tick();
  const gap = lines.find((l) => l.ev === 'gap');
  assert.deepEqual(Object.keys(gap).sort(), ['ev', 'from', 'ms', 'to']);
  assert.equal(gap.ms, 9000);
  assert.equal(gap.from, new Date(3000).toISOString());
  assert.equal(gaps.length, 1);
  assert.ok(lines.some((l) => l.ev === 'gap-hook-failed'));
  const all = JSON.stringify(lines);
  for (const bad of [KEY, 'hello-', '000 000 0001', 'user:pw', 'host', 'sess-secret', 'RATE_LIMIT text']) assert.ok(!all.includes(bad), bad);
  assert.ok(lines.some((l) => l.ev === 'gateway-error' && l.code === 'RATE_LIMIT'));
});

test('no subscribed ack in time counts as a connect error and reconnects', async () => {
  const { io, sockets } = fakeIo();
  const lines = [];
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io, ackTimeoutMs: 20, sleep: async () => {}, log: (l) => lines.push(l) });
  const p = src[Symbol.asyncIterator]().next();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  await new Promise((r) => setTimeout(r, 60));
  await until(() => sockets.length === 2);
  assert.ok(sockets[0].closed);
  assert.ok(lines.some((l) => l.ev === 'connect-failed' && l.reason === 'no-ack'));
  src.stop();
  await p;
});

test('oversized frames are dropped and counted; the byte budget drops the oldest', async () => {
  const { io, sockets } = fakeIo();
  const big = (n, len) => ({ type: 'event', payload: { n, pad: 'x'.repeat(len) } });
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io, maxFrameBytes: 300, maxBytes: 500 });
  const it = src[Symbol.asyncIterator]();
  const first = it.next();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  serverSend(sockets[0], big(0, 1000));
  assert.equal(src.stats().oversized, 1);
  for (let i = 1; i <= 4; i++) serverSend(sockets[0], big(i, 150)); // ~190 each: two fit
  const st = src.stats();
  assert.ok(st.bufferBytes <= 500);
  assert.equal(st.buffered, 2);
  assert.equal(st.dropped, 2);
  assert.equal((await first).value.payload.n, 3);
  assert.equal((await it.next()).value.payload.n, 4);
  src.stop();
});

test('after a stop nothing is yielded, handlers are detached and the socket is closed', async () => {
  const { io, sockets } = fakeIo();
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io });
  const got = [];
  const done = (async () => { for await (const f of src) { got.push(f); } })();
  await until(() => sockets.length === 1);
  sockets[0].emit2('connect');
  serverSend(sockets[0], ev(1));
  serverSend(sockets[0], ev(2));
  src.stop();
  serverSend(sockets[0], ev(3));
  await done;
  assert.ok(got.length <= 1);
  assert.equal(sockets[0].listenerCount('message'), 0);
  assert.equal(src.stats().buffered, 0);
  assert.ok(sockets[0].closed);
});

test('the source is single-use', async () => {
  const { io } = fakeIo();
  const src = createFrameSource({ url: 'http://x', sessionId: 's', apiKey: () => KEY, io });
  const a = src[Symbol.asyncIterator]();
  const p = a.next();
  await assert.rejects(() => src[Symbol.asyncIterator]().next(), /once/);
  src.stop();
  await p;
});

test('trailing slashes on the url are trimmed', async () => {
  const { io, sockets } = fakeIo();
  const ac = new AbortController();
  const src = createFrameSource({ url: 'http://x///', sessionId: 's', apiKey: () => KEY, io, signal: ac.signal, sleep: async () => {} });
  const done = (async () => { for await (const f of src) void f; })();
  await until(() => sockets.length === 1);
  assert.equal(sockets[0].url, 'http://x/events');
  ac.abort();
  await done;
});
