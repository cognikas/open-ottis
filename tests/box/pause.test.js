// The pause (docs/phase-2b.md §8): faults counted in box_state, box-paused after 3, probes every 60 s, alerts once an hour per cause.
// A fake clock and a held probe timer; the fake box on 127.0.0.1.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { recordSuccess } from '../../harness/box/state.js';
import { FAKE_KEY, FakeBoxState, fakeBox, fakeClock, fakeTimers, input, keyFile, makeClient, sendJson } from './helpers.js';

const MESSAGES = 'POST /v1/messages';
const error500 = (req, res) => sendJson(res, 500, { error: { code: 500, message: 'fake', type: 'server_error' } });
const endTurn = (req, res) => sendJson(res, 200, { content: [], stop_reason: 'end_turn' });

/** Waits for what a fired timer started (its callback is not awaited). */
async function until(check, ms = 2_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function setup(t, overrides) {
  const box = await fakeBox(overrides);
  const key = keyFile();
  t.after(async () => {
    await box.close();
    key.remove();
  });
  return { box, key };
}

describe('the pause after 3 box faults', () => {
  test('pause, box-paused at once, the probe every 60 s (a failed one adds nothing), the resume', async (t) => {
    let healthy = true;
    let failing = true;
    const { box, key } = await setup(t, {
      'GET /health': (req, res) => (healthy ? sendJson(res, 200, { status: 'ok' }) : sendJson(res, 503, { error: { code: 503, message: 'fake', type: 'unavailable_error' } })),
      [MESSAGES]: (req, res) => (failing ? error500(req, res) : endTurn(req, res)),
    });
    const { client, alerts, clock, timers, logs } = makeClient({ lan: box.url, key: key.file });

    for (let n = 1; n <= 3; n++) {
      const r = await client.call(input('loop'));
      assert.equal(r.code, 'box-error', `call ${n}`);
      assert.deepEqual(alerts, n < 3 ? [] : [{ type: 'box.paused', ids: { count: 3, code: 'error-response' } }]);
    }
    assert.deepEqual(await client.status(), { paused: true, failures: 3, cause: 'failures' });
    assert.equal(timers.active, 1);
    assert.deepEqual(timers.intervals, [60_000]);
    assert.ok(logs.some((e) => e.event === 'box.paused'));

    const before = box.requests.length;
    assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-paused', kind: 'loop', reason: 'failures' });
    assert.equal(box.requests.length, before, 'nothing sent while paused, not even /health');

    clock.advance(30_000);
    assert.deepEqual(await client.probe(), { paused: true });
    assert.equal(box.requests.length, before, 'no probe before 60 s');

    healthy = false;
    for (let n = 1; n <= 5; n++) {
      clock.advance(60_000);
      assert.deepEqual(await client.probe(), { paused: true });
    }
    assert.deepEqual(box.paths().slice(before), Array(5).fill('GET /health'), 'one probe a minute, each failed');
    assert.deepEqual(await client.status(), { paused: true, failures: 3, cause: 'failures' }, 'failed probes do not grow the count');
    assert.equal(alerts.length, 1);

    clock.advance(59_000);
    assert.deepEqual(await client.probe(), { paused: true });
    assert.equal(box.requests.length, before + 5, 'not again before another 60 s');

    healthy = true;
    failing = false;
    clock.advance(1_000);
    assert.deepEqual(await client.probe(), { paused: false });
    assert.deepEqual(alerts, [
      { type: 'box.paused', ids: { count: 3, code: 'error-response' } },
      { type: 'box.resumed', ids: {} },
    ]);
    assert.deepEqual(await client.status(), { paused: false, failures: 0, cause: null });
    assert.equal(timers.active, 0, 'the probe timer stops');

    assert.equal((await client.call(input('loop'))).ok, true);
    assert.deepEqual(box.paths().slice(before + 6), [MESSAGES], 'the good probe was the health check; the prefix is cached');
  });

  test('a client that only reads the status (the loop, restarted while paused) starts the probe and lifts the pause', async (t) => {
    const { box, key } = await setup(t);
    const { client, state, timers } = makeClient({ lan: box.url, key: key.file, holder: 'loop' });
    assert.deepEqual(await client.status(), { paused: false, failures: 0, cause: null });
    assert.equal(timers.active, 0, 'no pause, no timer');

    // Paused by another process before this one started; this client has made no call.
    state.docs.set('health', { _id: 'health', failures: 3, paused: true, cause: 'failures' });
    assert.deepEqual(await client.status(), { paused: true, failures: 3, cause: 'failures' });
    assert.equal(timers.active, 1, 'seeing the pause starts the probe timer');
    assert.deepEqual(timers.intervals, [60_000]);
    await client.status();
    assert.equal(timers.active, 1, 'one timer, however often the status is read');
    assert.equal(box.requests.length, 0, 'reading the status sends nothing');

    timers.fire();
    await until(() => timers.active === 0);
    assert.deepEqual(box.paths(), ['GET /health'], 'the timer probed: /health passed');
    assert.deepEqual(await client.status(), { paused: false, failures: 0, cause: null }, 'the pause lifted');
  });

  test('an auth pause seen only through the status: the timer\'s probe is keyed, and lifts it', async (t) => {
    const { box, key } = await setup(t);
    const { client, state, timers } = makeClient({ lan: box.url, key: key.file, holder: 'loop' });
    state.docs.set('health', { _id: 'health', failures: 0, paused: true, cause: 'auth' });
    assert.deepEqual(await client.status(), { paused: true, failures: 0, cause: 'auth' });
    assert.equal(timers.active, 1);
    timers.fire();
    await until(() => timers.active === 0);
    assert.deepEqual(box.paths(), ['GET /health', 'POST /v1/messages/count_tokens']);
    assert.equal(box.requests[1].headers['x-api-key'], FAKE_KEY, 'with this process\'s key');
    assert.equal((await client.status()).paused, false);
  });

  test('a success ends the run: fail, fail, ok, fail, fail is not a pause', async (t) => {
    const results = [false, false, true, false, false];
    let i = 0;
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => (results[i++] ? endTurn(req, res) : error500(req, res)) });
    const { client, alerts } = makeClient({ lan: box.url, key: key.file });
    for (let n = 0; n < results.length; n++) await client.call(input('loop'));
    assert.deepEqual(await client.status(), { paused: false, failures: 2, cause: null });
    assert.deepEqual(alerts, []);
  });

  test('a success while paused does not zero the count (a call in flight across a pause)', async () => {
    const state = new FakeBoxState();
    state.docs.set('health', { _id: 'health', failures: 3, paused: true, cause: 'failures' });
    await recordSuccess(state, new Date());
    assert.equal(state.doc('health').failures, 3);
    state.docs.set('health', { _id: 'health', failures: 2, paused: false });
    await recordSuccess(state, new Date());
    assert.equal(state.doc('health').failures, 0);
  });

  test('failed health checks count too, and network errors', async (t) => {
    const { box, key } = await setup(t, { 'GET /health': (req) => req.socket.destroy() });
    const { client, alerts } = makeClient({ lan: box.url, key: key.file });
    for (let n = 0; n < 3; n++) assert.equal((await client.call(input('loop'))).reason, 'health');
    assert.deepEqual(alerts, [{ type: 'box.paused', ids: { count: 3, code: 'health' } }]);
    assert.equal((await client.call(input('loop'))).code, 'box-paused');
    assert.equal(box.messages().length, 0);
  });

  test('requests the box rejects (400, 404, 413, 422) never pause it', async (t) => {
    const statuses = [400, 404, 413, 422, 400, 404];
    let i = 0;
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, statuses[i++], { error: { type: 'invalid_request_error' } }) });
    const { client, alerts } = makeClient({ lan: box.url, key: key.file });
    for (let n = 0; n < statuses.length; n++) assert.equal((await client.call(input('loop'))).reason, 'rejected');
    assert.deepEqual(await client.status(), { paused: false, failures: 0, cause: null });
    assert.deepEqual(alerts, []);
  });

  test('box.paused at most once an hour per cause; box.resumed only for an alerted pause', async (t) => {
    // /health is fine but /v1/messages keeps failing: pause, resume, pause... every 10 minutes.
    const { box, key } = await setup(t, { [MESSAGES]: error500 });
    const { client, alerts, clock } = makeClient({ lan: box.url, key: key.file });
    const cycle = async () => {
      for (let n = 0; n < 3; n++) await client.call(input('loop'));
      assert.equal((await client.status()).paused, true);
      clock.advance(10 * 60_000);
      assert.deepEqual(await client.probe(), { paused: false });
    };
    for (let n = 0; n < 6; n++) await cycle(); // minutes 0 to 50
    assert.deepEqual(alerts.map((a) => a.type), ['box.paused', 'box.resumed'], 'the first pause alone in the hour');
    await cycle(); // minute 60: an hour after the first alert
    assert.deepEqual(alerts.map((a) => a.type), ['box.paused', 'box.resumed', 'box.paused', 'box.resumed']);
  });

  test('shared across clients: one pauses, both stop; one probe per interval; one alert each way', async (t) => {
    let fail = true;
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => (fail ? error500(req, res) : endTurn(req, res)) });
    const state = new FakeBoxState();
    const clock = fakeClock();
    const a = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'loop' });
    const b = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'tools', timers: fakeTimers() });
    await a.client.call(input('loop'));
    await b.client.call(input('summary'));
    await a.client.call(input('loop'));
    assert.equal(a.alerts.length + b.alerts.length, 1);
    assert.equal((await b.client.call(input('summary'))).code, 'box-paused');
    assert.equal(b.timers.active, 1, 'the client that saw the pause probes too');

    fail = false;
    clock.advance(60_000);
    const before = box.requests.length;
    const [pa, pb] = await Promise.all([a.client.probe(), b.client.probe()]);
    assert.deepEqual(box.paths().slice(before), ['GET /health'], 'one probe between them');
    assert.ok(pa.paused === false || pb.paused === false);
    assert.equal([...a.alerts, ...b.alerts].filter((x) => x.type === 'box.resumed').length, 1);
    assert.equal((await b.client.call(input('summary'))).ok, true);
    assert.equal((await a.client.probe()).paused, false);
    assert.equal((await b.client.probe()).paused, false);
    assert.equal(a.timers.active + b.timers.active, 0);
  });

  test('close() stops the probe timer, and a later pause starts none', async (t) => {
    const { box, key } = await setup(t, { [MESSAGES]: error500 });
    const { client, timers } = makeClient({ lan: box.url, key: key.file });
    client.close();
    for (let n = 0; n < 3; n++) await client.call(input('loop'));
    assert.equal((await client.status()).paused, true);
    assert.equal(timers.active, 0);
  });

  test('Mongo down: unavailable (state), nothing sent, nothing counted', async (t) => {
    const { box, key } = await setup(t);
    const { client, state, timers } = makeClient({ lan: box.url, key: key.file });
    state.failWhen = () => true;
    assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-unavailable', kind: 'loop', reason: 'state' });
    assert.deepEqual(box.requests, []);
    assert.equal(await client.status(), null);
    assert.equal(timers.active, 0, 'an unknown state starts no probe');
    assert.deepEqual(await client.probe(), { paused: null });
  });
});

describe('the auth pause', () => {
  test('a 401 pauses at once; over 10 minutes of probes and calls with the bad key: one alert, never resumed; the right key resumes', async (t) => {
    const RIGHT = 'right-fake-key';
    const keyed = (ok) => (req, res, recorded) => (req.headers['x-api-key'] === RIGHT ? ok(req, res, recorded) : sendJson(res, 401, { error: { message: 'Invalid API Key', type: 'authentication_error', code: 401 } }));
    const { box, key } = await setup(t, {
      [MESSAGES]: keyed(endTurn),
      'POST /v1/messages/count_tokens': keyed((req, res) => sendJson(res, 200, { input_tokens: 2403 })),
    });
    const { client, alerts, clock, timers } = makeClient({ lan: box.url, key: key.file });

    const first = await client.call(input('loop'));
    assert.deepEqual([first.code, first.reason, first.status], ['box-error', 'auth', 401]);
    assert.deepEqual(await client.status(), { paused: true, failures: 0, cause: 'auth' });
    assert.equal(timers.active, 1);

    for (let minute = 1; minute <= 10; minute++) {
      clock.advance(60_000);
      assert.deepEqual(await client.probe(), { paused: true }, `minute ${minute}`);
      assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-paused', kind: 'loop', reason: 'auth' });
    }
    assert.deepEqual(alerts, [{ type: 'box.paused', ids: { code: 'auth' } }], 'exactly one alert');
    const probes = box.requests.slice(2);
    assert.equal(probes.filter((r) => r.path === '/health').length, 10);
    const counts = probes.filter((r) => r.path === '/v1/messages/count_tokens');
    assert.equal(counts.length, 10, 'every probe is keyed');
    assert.ok(counts.every((r) => r.headers['x-api-key'] === FAKE_KEY));
    assert.equal(box.messages().length, 0);
    assert.equal((await client.status()).failures, 0, 'an auth pause is not a run of box faults');

    key.write(RIGHT);
    clock.advance(60_000);
    assert.deepEqual(await client.probe(), { paused: false });
    assert.deepEqual(alerts.at(-1), { type: 'box.resumed', ids: {} });
    assert.equal((await client.call(input('loop'))).ok, true);
  });

  test('/health alone does not lift an auth pause; a missing key keeps it', async (t) => {
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 403, { error: { type: 'permission_error' } }) });
    const { client, clock } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('loop'));
    assert.equal((await client.status()).cause, 'auth');
    key.remove();
    clock.advance(60_000);
    assert.deepEqual(await client.probe(), { paused: true });
    assert.equal(box.requests.at(-1).path, '/health', 'the key could not be read: no keyed request');
  });

  test('shared: an auth fault in one container pauses the other', async (t) => {
    const { box, key } = await setup(t);
    const state = new FakeBoxState();
    const clock = fakeClock();
    const loop = makeClient({ lan: box.url, key: `${key.file}.missing`, state, clock, holder: 'loop' });
    const tools = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'tools' });
    assert.equal((await loop.client.call(input('loop'))).reason, 'key');
    assert.deepEqual(await tools.client.call(input('summary')), { ok: false, code: 'box-paused', kind: 'summary', reason: 'auth' });
    // The tools' keyed probe passes, so it resumes; the loop's next call pauses again, silently within the hour.
    clock.advance(60_000);
    assert.deepEqual(await tools.client.probe(), { paused: false });
    assert.equal((await loop.client.call(input('loop'))).reason, 'key');
    const all = [...loop.alerts, ...tools.alerts].map((a) => a.type);
    assert.deepEqual(all.sort(), ['box.paused', 'box.resumed']);
  });
});
