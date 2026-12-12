// The tools service's HTTP edge on an in-process server: Host allowlist (421), no browser (403), no cookies, GET and
// POST only, /tools/v1/ paths, the 64 KiB JSON cap, the capped readers, and /healthz.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { capStream, hostAllowlist, MAX_API_BODY, MAX_FILE_BODY, readCapped, readJson } from '../../tools/http.ts';
import { isApiPath } from '../../http/guard.js';
import { fakePolicy, HOST, PORT, RAW, startApp } from './helpers.js';

const tokenReads = (t) => t.ops.filter((o) => o.coll === 'betterauth_apikey').length;

describe('guards', () => {
  let t;
  before(async () => (t = await startApp()));
  after(() => t.close());

  test('the Host allowlist: ottis-tools.localhost:<port> and ottis-tools:<port>, exactly', async () => {
    assert.deepEqual([...hostAllowlist(PORT)], [`ottis-tools.localhost:${PORT}`, `ottis-tools:${PORT}`]);
    for (const host of [HOST, `ottis-tools:${PORT}`, `OTTIS-TOOLS.LOCALHOST:${PORT}`]) {
      const r = await t.request({ path: '/tools/v1/definitions', token: RAW.loop, headers: { host } });
      assert.equal(r.status, 200, host);
    }
    for (const host of ['localhost', `localhost:${PORT}`, `127.0.0.1:${PORT}`, 'ottis-tools.localhost', `ottis-tools.localhost:${PORT + 1}`, `ottis-panel.localhost:4784`, `evil.example:${PORT}`, `${HOST}, evil.example`, `[::1]:${PORT}`, '']) {
      const r = await t.request({ path: '/tools/v1/definitions', token: RAW.loop, headers: { host } });
      assert.equal(r.status, 421, JSON.stringify(host));
      assert.equal(r.json.error, 'misdirected');
    }
    // /healthz is behind the same check.
    assert.equal((await t.request({ path: '/healthz', headers: { host: `localhost:${PORT}` } })).status, 421);
  });

  test('any Origin is refused (403), even its own name or "null"; so are the Sec-Fetch headers', async () => {
    for (const origin of [`http://${HOST}`, 'null', 'http://evil.example', '']) {
      const r = await t.request({ path: '/tools/v1/definitions', token: RAW.loop, headers: { origin } });
      assert.equal(r.status, 403, JSON.stringify(origin));
      assert.equal(r.json.error, 'forbidden');
    }
    for (const h of ['sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest']) {
      assert.equal((await t.request({ path: '/tools/v1/definitions', token: RAW.loop, headers: { [h]: 'cross-site' } })).status, 403, h);
    }
    const post = await t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.loop, headers: { origin: 'http://evil.example', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(post.status, 403);
  });

  test('no cookie is read or set: a cookie authenticates nothing, and no response sets one', async () => {
    const r = await t.request({ path: '/tools/v1/definitions', headers: { cookie: 'better-auth.session_token=fake; ottis=fake' } });
    assert.equal(r.status, 401);
    const ok = await t.request({ path: '/tools/v1/definitions', token: RAW.loop, headers: { cookie: 'a=b' } });
    assert.equal(ok.status, 200);
    for (const res of [r, ok, await t.request({ path: '/healthz' })]) assert.equal(res.headers['set-cookie'], undefined);
  });

  test('GET and POST only; no CORS preflight', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD', 'TRACE']) {
      const r = await t.request({ method, path: '/tools/v1/definitions', token: RAW.loop });
      assert.equal(r.status, 405, method);
    }
    assert.equal((await t.request({ method: 'POST', path: '/tools/v1/definitions', token: RAW.loop, headers: { 'content-type': 'application/json' }, body: '{}' })).status, 405);
    assert.equal((await t.request({ method: 'GET', path: '/tools/v1/call', token: RAW.loop })).status, 405);
  });

  test("paths: /tools/v1/ only, by isApiPath's rules", async () => {
    for (const path of ['/', '/tools', '/tools/v1', '/tools/v1/', '/tools/v2/definitions', '/api/v1/policy/chats', '/tools/v1/../v1/definitions', '/tools/v1/./definitions', '/tools/v1//definitions', '/tools/v1/%2e%2e/definitions', '/tools/v1/defs%2Finitions', '/tools/v1/definitions%00', '/tools/v1/nothing-here', '/TOOLS/v1/definitions']) {
      const r = await t.request({ path, token: RAW.loop });
      assert.equal(r.status, 404, path);
    }
    assert.equal(isApiPath('/tools/v1/events/evt:20261209-fakeevt001/lease', '/tools/v1/'), true, 'event ids pass the segment rule');
    assert.equal(isApiPath('/tools/v1/definitions?x=1', '/tools/v1/'), true);
    assert.equal(isApiPath('/api/v1/proposals'), true, "the panel's default prefix is unchanged");
    assert.equal(isApiPath('/tools/v1/definitions', '/api/v1/'), false);
    assert.equal((await t.request({ path: `/tools/v1/${'a'.repeat(2100)}`, token: RAW.loop })).status, 414);
  });

  test('every answer carries the base security headers and no-store', async () => {
    const r = await t.request({ path: '/tools/v1/definitions', token: RAW.loop });
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal((await t.request({ path: '/nowhere' })).headers['x-content-type-options'], 'nosniff');
  });

  test('a GET with a body is refused', async () => {
    assert.equal((await t.request({ path: '/tools/v1/definitions', token: RAW.loop, body: 'x' })).status, 400);
    assert.equal((await t.request({ path: '/healthz', chunks: ['x'] })).status, 400);
  });
});

describe('body caps', () => {
  let t;
  before(async () => (t = await startApp()));
  after(() => t.close());
  const post = (extra) => t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.loop, headers: { 'content-type': 'application/json', ...extra.headers }, ...extra });

  test('a declared length over 64 KiB is refused before the token is even looked up', async () => {
    const before = tokenReads(t);
    const r = await t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.loop, headers: { 'content-type': 'application/json', 'content-length': String(MAX_API_BODY + 1) }, body: '' });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'too-large');
    assert.equal(r.headers.connection, 'close');
    assert.equal(tokenReads(t), before, 'no token work');
    const odd = await t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.loop, headers: { 'content-type': 'application/json', 'content-length': '1e3' }, body: '' });
    assert.equal(odd.status, 400);
  });

  test('a streamed (chunked) body is cut as soon as it passes 64 KiB', async () => {
    const big = 'x'.repeat(40 * 1024);
    const r = await post({ chunks: ['{"pad":"', big, big, '"}'] });
    assert.equal(r.status, 413);
    assert.equal(r.json.error, 'too-large');
  });

  test('a body of exactly 64 KiB is read; one byte more is not', async () => {
    const at = (n) => {
      const head = '{"event_id":"evt:20261209-fakeevt001","tool_use_id":"toolu_fake1","name":"no_action","input":{"reason":"';
      return `${head}${'x'.repeat(n - head.length - 3)}"}}`;
    };
    assert.equal(Buffer.byteLength(at(MAX_API_BODY)), MAX_API_BODY);
    const ok = await post({ chunks: [at(MAX_API_BODY)] });
    assert.equal(ok.status, 200, 'read and answered (no event yet)');
    assert.equal(ok.json.content.error, 'no-event');
    assert.equal((await post({ chunks: [at(MAX_API_BODY + 1)] })).status, 413);
  });

  test('JSON only: the media type, strict UTF-8, one JSON value', async () => {
    assert.equal((await post({ headers: { 'content-type': 'text/plain' }, body: '{}' })).status, 415);
    assert.equal((await post({ headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' })).status, 415);
    assert.equal((await t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.loop, body: '{}' })).status, 415);
    assert.equal((await post({ body: Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d]) })).status, 400);
    assert.equal((await post({ body: '{"a":1}{"b":2}' })).status, 400);
    assert.equal((await post({ body: '' })).status, 400);
    assert.equal((await post({ headers: { 'content-type': 'application/json; charset=utf-8' }, body: '{}' })).status, 400, 'parsed, then a broken envelope');
  });
});

describe('the capped readers (reused by B10)', () => {
  const fakeReq = (chunks, headers = {}) => Object.assign(Readable.from(chunks.map((c) => Buffer.from(c))), { headers });

  test('readCapped: a declared length over the cap is refused unread; a growing body stops at the cap', async () => {
    let read = false;
    const lying = Object.assign(new Readable({ read: () => (read = true) }), { headers: { 'content-length': '11' } });
    assert.deepEqual(await readCapped(lying, 10), { ok: false, code: 'too-large' });
    assert.equal(read, false);
    assert.deepEqual(await readCapped(fakeReq(['abcde', 'fghij', 'X'], { 'transfer-encoding': 'chunked' }), 10), { ok: false, code: 'too-large' });
    assert.deepEqual(await readCapped(fakeReq(['abcde', 'fghijX'], { 'content-length': '10' }), 10), { ok: false, code: 'too-large' }, 'a lying Content-Length');
    const ok = await readCapped(fakeReq(['abcde', 'fghij']), 10);
    assert.equal(ok.ok, true);
    assert.equal(ok.body.toString(), 'abcdefghij');
    assert.deepEqual(await readCapped(fakeReq([], { 'content-length': 'ten' }), 10), { ok: false, code: 'bad-request' });
  });

  test('readCapped: an aborted body is a bad request', async () => {
    const s = new PassThrough();
    s.headers = {};
    const p = readCapped(s, 100);
    s.write('abc');
    s.destroy(new Error('aborted'));
    assert.deepEqual(await p, { ok: false, code: 'bad-request' });
  });

  test('readJson: type, cap and parse', async () => {
    assert.deepEqual(await readJson(fakeReq(['{"a":1}'], { 'content-type': 'application/json' })), { ok: true, value: { a: 1 } });
    assert.deepEqual(await readJson(fakeReq(['{}'], { 'content-type': 'text/json' })), { ok: false, code: 'unsupported-media-type' });
    assert.deepEqual(await readJson(fakeReq(['{"a":"', 'x'.repeat(20), '"}'], { 'content-type': 'application/json' }), 10), { ok: false, code: 'too-large' });
  });

  test('capStream: a stream stage that fails past its cap (file posts, 16 MiB)', async () => {
    assert.equal(MAX_FILE_BODY, 16 * 1024 * 1024);
    const out = [];
    const sink = new PassThrough();
    sink.on('data', (c) => out.push(c));
    await pipeline(Readable.from([Buffer.alloc(6), Buffer.alloc(4)]), capStream(10), sink);
    assert.equal(Buffer.concat(out).length, 10);
    await assert.rejects(pipeline(Readable.from([Buffer.alloc(6), Buffer.alloc(5)]), capStream(10), new PassThrough().resume()), (e) => e.code === 'too-large');
  });
});

describe('/healthz', () => {
  const probe = (ok) => ({ health: async () => ok });

  test('ok only when Mongo answers, the policy is loaded and OpenWA answers; no token needed', async () => {
    const t = await startApp({ openwa: probe(true) });
    try {
      const r = await t.request({ path: '/healthz' });
      assert.equal(r.status, 200);
      assert.equal(r.text, 'ok');
      assert.match(r.headers['content-type'], /^text\/plain/);
      assert.equal((await t.request({ path: '/healthz?verbose=1' })).text, 'ok', 'nothing else, whatever is asked');
    } finally {
      await t.close();
    }
  });

  for (const [label, over, mutate] of [
    ['no OpenWA probe configured (until B5)', { openwa: null }],
    ['OpenWA does not answer', { openwa: probe(false) }],
    ['OpenWA throws', { openwa: { health: async () => { throw new Error('fake down'); } } }],
    ['the policy is unavailable', { openwa: probe(true), policy: fakePolicy(false) }],
    ['Mongo does not answer', { openwa: probe(true) }, (t) => (t.state.down = true)],
  ]) {
    test(`unavailable when ${label}, and says nothing more`, async () => {
      const t = await startApp(over);
      try {
        mutate?.(t);
        const r = await t.request({ path: '/healthz' });
        assert.equal(r.status, 503);
        assert.equal(r.text, 'unavailable');
      } finally {
        await t.close();
      }
    });
  }

  test('POST to /healthz is refused', async () => {
    const t = await startApp({ openwa: probe(true) });
    try {
      assert.equal((await t.request({ method: 'POST', path: '/healthz', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 405);
    } finally {
      await t.close();
    }
  });
});
