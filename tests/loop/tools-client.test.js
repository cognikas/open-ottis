// harness/loop/tools-client.js against a small in-process server on 127.0.0.1: the Host header the
// service answers to, the bearer token read for each request and never kept, the endpoints' answers
// mapped as the core reads them, and a network failure that never throws. Fake token, built at run time.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createToolsClient } from '../../harness/loop/tools-client.js';

const TOKEN = `ottis_${'L'.repeat(64)}`;

describe('the loop tools client', () => {
  let server;
  let port;
  const seen = [];
  let plan = () => ({ status: 200, body: {} });

  before(async () => {
    server = createServer((req, res) => {
      const parts = [];
      req.on('data', (c) => parts.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(parts).toString('utf8');
        seen.push({ method: req.method, path: req.url, host: req.headers.host, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
        const p = plan(req);
        res.writeHead(p.status, { 'content-type': 'application/json', ...(p.headers ?? {}) });
        res.end(p.status === 204 ? undefined : JSON.stringify(p.body));
      });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  after(() => new Promise((r) => server.close(r)));

  const client = (token = () => TOKEN) => createToolsClient({ url: `http://127.0.0.1:${port}`, token });

  test('a loopback URL is sent with the one Host the service answers to; the token is a bearer, read for each request', async () => {
    let n = 0;
    const c = client(() => (++n === 1 ? TOKEN : `ottis_${'M'.repeat(64)}`));
    plan = () => ({ status: 200, body: [{ name: 'no_action' }], headers: { etag: '"sha256-abc"' } });
    seen.length = 0;
    assert.deepEqual(await c.definitions(), { ok: true, tools: [{ name: 'no_action' }], etag: '"sha256-abc"' });
    await c.definitions();
    assert.deepEqual(seen.map((s) => [s.method, s.path, s.host, s.auth]), [
      ['GET', '/tools/v1/definitions', `ottis-tools.localhost:${port}`, `Bearer ${TOKEN}`],
      ['GET', '/tools/v1/definitions', `ottis-tools.localhost:${port}`, `Bearer ottis_${'M'.repeat(64)}`],
    ]);
  });

  test('take: 204 is empty, 200 is an event with its view; the endpoints take the event id in the path', async () => {
    const c = client();
    plan = () => ({ status: 204 });
    assert.deepEqual(await c.take(), { ok: true, empty: true });
    plan = () => ({ status: 200, body: { event_id: 'evt:20261209-fakeclient1', view: { kind: 'wa-message' }, lease_until: 'x' } });
    assert.deepEqual(await c.take(), { ok: true, empty: false, eventId: 'evt:20261209-fakeclient1', view: { kind: 'wa-message' } });
    seen.length = 0;
    plan = () => ({ status: 200, body: { model_calls: 1, remaining: 4 } });
    assert.deepEqual(await c.modelCall('evt:20261209-fakeclient1'), { ok: true, remaining: 4 });
    plan = () => ({ status: 409, body: { error: 'cap-reached' } });
    assert.deepEqual(await c.modelCall('evt:20261209-fakeclient1'), { ok: false, code: 'cap-reached' });
    plan = () => ({ status: 404, body: { error: 'no-event' } });
    assert.deepEqual(await c.modelCall('evt:20261209-fakeclient1'), { ok: false, code: 'no-event' });
    plan = () => ({ status: 200, body: {} });
    assert.deepEqual(await c.done('evt:20261209-fakeclient1', 'failed', 'box-error'), { ok: true });
    await c.done('evt:20261209-fakeclient1', 'acted');
    assert.deepEqual(seen.map((s) => [s.path, s.body]), [
      ['/tools/v1/events/evt%3A20261209-fakeclient1/model-call', undefined],
      ['/tools/v1/events/evt%3A20261209-fakeclient1/model-call', undefined],
      ['/tools/v1/events/evt%3A20261209-fakeclient1/model-call', undefined],
      ['/tools/v1/events/evt%3A20261209-fakeclient1/done', { outcome: 'failed', code: 'box-error' }],
      ['/tools/v1/events/evt%3A20261209-fakeclient1/done', { outcome: 'acted' }],
    ]);
  });

  test('call: the body is the envelope and nothing else; a tool error is an answer, a broken envelope is not', async () => {
    const c = client();
    seen.length = 0;
    plan = () => ({ status: 200, body: { is_error: true, content: { error: 'not-allowed', message: 'fake' } } });
    assert.deepEqual(await c.call({ eventId: 'evt:20261209-fakeclient1', toolUseId: 'tu1', name: 'send_message', input: { text: 'x' } }), { ok: true, isError: true, content: { error: 'not-allowed', message: 'fake' } });
    assert.deepEqual(seen[0].body, { event_id: 'evt:20261209-fakeclient1', tool_use_id: 'tu1', name: 'send_message', input: { text: 'x' } });
    plan = () => ({ status: 400, body: { error: 'bad-request' } });
    assert.deepEqual(await c.call({ eventId: 'evt:20261209-fakeclient1', toolUseId: 'tu1', name: 'x', input: {} }), { ok: false, status: 400, unknown: false });
  });

  test('a network failure, or no token, answers status 0 and never throws; a URL with a path or credentials is refused', async () => {
    const dead = createToolsClient({ url: 'http://127.0.0.1:9', token: () => TOKEN });
    assert.deepEqual(await dead.take(), { ok: false, reason: 'tools-unreachable' });
    assert.deepEqual(await dead.call({ eventId: 'e', toolUseId: 't', name: 'n', input: {} }), { ok: false, status: 0, unknown: false });
    seen.length = 0;
    assert.deepEqual(await client(() => '').take(), { ok: false, reason: 'tools-unreachable' });
    assert.equal(seen.length, 0, 'no token, no request');
    for (const url of ['http://user:pw@127.0.0.1:1', 'http://127.0.0.1:1/x', 'https://127.0.0.1:1']) assert.throws(() => createToolsClient({ url, token: () => TOKEN }), TypeError);
  });

  test('a call that goes out and gets no answer in time is an unknown outcome; /call waits longer than the other endpoints', async () => {
    const s = createServer(() => {}); // takes the request, never answers
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    const c = createToolsClient({ url: `http://127.0.0.1:${s.address().port}`, token: () => TOKEN, timeoutMs: 40, callTimeoutMs: 200 });
    const t0 = Date.now();
    assert.deepEqual(await c.take(), { ok: false, reason: 'tools-unreachable' });
    const fast = Date.now() - t0;
    assert.ok(fast < 150, 'take gives up at the short limit');
    const t1 = Date.now();
    assert.deepEqual(await c.call({ eventId: 'e', toolUseId: 't', name: 'catch_up', input: {} }), { ok: false, status: 0, unknown: true });
    assert.ok(Date.now() - t1 >= 180, 'call waits for its own, longer limit');
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  });

  test('localhost is sent with the service host name, with its port', async () => {
    const seenHost = [];
    const s = createServer((req, res) => {
      seenHost.push(req.headers.host);
      res.writeHead(204).end();
    });
    await new Promise((r) => s.listen(0, '127.0.0.1', r));
    // localhost resolves to loopback everywhere; it is in the loopback list, so it takes the service's own Host.
    const c = createToolsClient({ url: `http://localhost:${s.address().port}`, token: () => TOKEN });
    await c.take();
    assert.deepEqual(seenHost, [`ottis-tools.localhost:${s.address().port}`]);
    await new Promise((r) => s.close(r));
  });
});
