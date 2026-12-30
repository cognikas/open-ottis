// The real OpenWA adapter (tools/openwa/client.ts) against the fake behind HTTP and raw servers for what the fake
// never does (oversized answers, redirects, crafted ids). Offline: servers on 127.0.0.1 only. Fake ids only.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createOpenWaClient } from '../../tools/openwa/client.ts';
import { createFakeOpenWa, FAKE_API_KEY, FAKE_MARKER } from '../../tools/openwa/fake.ts';
import { startFakeOpenWaServer } from '../../tools/openwa/fake-server.ts';
import { MESSAGE_KEY, OpenWaError } from '../../tools/openwa/types.ts';

const DM = '000000000000001@lid';
const GROUP = '120363000000000001@g.us';
const MEMBER = '000000000000003@lid';
// 'FE': never one of the fake's own keys (they start with 'FA').
const KEY = `FE${'0'.repeat(13)}1`;
const FAST = { send: 2000, read: 2000, health: 2000 };
const UNAVAILABLE = { status: 'failed', code: 'unavailable' };
const failedWith = (code) => ({ status: 'failed', code });

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

async function fakeServer(opts) {
  const s = await startFakeOpenWaServer(opts);
  servers.push(s);
  s.wa.addChat(DM, 'Fake partner');
  s.wa.addChat(GROUP, 'Fake group');
  return s;
}

const client = (s, over = {}) => createOpenWaClient({ baseUrl: s.url, session: 'ottis', apiKey: () => FAKE_API_KEY, requireFakeMarker: true, timeouts: FAST, ...over });
const rejectsWith = (p, code) => assert.rejects(p, (err) => err instanceof OpenWaError && err.code === code);
const posts = (s) => s.requests.filter((r) => r.method === 'POST');
const onlyKeylessHealth = (reqs) => reqs.every((r) => r.method === 'GET' && r.path === '/api/health' && !r.withKey);

/** A raw server on 127.0.0.1 that answers with `handler(req, res, body)`; `hits` lists "METHOD /path". */
async function rawServer(handler) {
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.on('error', () => undefined);
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const s = {
    url: `http://127.0.0.1:${server.address().port}`,
    hits,
    close: () => {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
  servers.push(s);
  return s;
}

const json = (res, status, body) => {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) });
  res.end(text);
};

/** A port nothing listens on right now. */
async function closedPort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

describe('fake mode: the marker', () => {
  test('until the marker is seen, only the keyless health request goes out, and every call is refused', async () => {
    const s = await fakeServer();
    s.wa.state.marker = false; // as the real OpenWA answers
    const c = client(s);
    assert.deepEqual(await c.sendText(DM, 'hi'), UNAVAILABLE);
    assert.deepEqual(await c.forward({ from: DM, to: GROUP, key: KEY }), UNAVAILABLE);
    await rejectsWith(c.messages(DM), 'unavailable');
    await rejectsWith(c.chats(), 'unavailable');
    await rejectsWith(c.downloadMedia(DM, KEY), 'unavailable');
    assert.equal(await c.health(), false);
    assert.ok(s.requests.length >= 6);
    assert.ok(onlyKeylessHealth(s.requests), JSON.stringify(s.requests));
    assert.equal(s.wa.sends.length, 0);

    s.wa.state.marker = true;
    assert.equal((await c.sendText(DM, 'hi')).status, 'sent', 'the first call checks for the marker itself');
    assert.equal(await c.health(), true);

    // A failed health check asks for the marker again before anything else goes out.
    s.wa.state.marker = false;
    assert.equal(await c.health(), false);
    const seen = s.requests.length;
    assert.deepEqual(await c.sendText(DM, 'again'), UNAVAILABLE);
    assert.ok(onlyKeylessHealth(s.requests.slice(seen)));
    assert.equal(s.wa.sends.length, 1);
  });

  test('the fake binds 127.0.0.1 by default; its health carries the marker, which a live adapter does not need', async () => {
    const s = await fakeServer();
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
    const r = await fetch(`${s.url}/api/health`).then((x) => x.json());
    assert.equal(r.status, 'ok');
    assert.equal(r.ottisFake, FAKE_MARKER);
    const live = client(s, { requireFakeMarker: false });
    assert.equal(await live.health(), true);
  });
});

describe('the key', () => {
  test('read on every call, sent as X-API-Key to the session routes only, never to /api/health', async () => {
    const s = await fakeServer();
    let reads = 0;
    const c = client(s, { apiKey: () => (reads++, FAKE_API_KEY) });
    assert.equal(await c.health(), true);
    assert.equal((await c.sendText(DM, 'x')).status, 'sent');
    await c.messages(DM);
    assert.equal(reads, 3);
    const keyed = s.requests.filter((r) => r.path.startsWith('/api/sessions/'));
    assert.equal(keyed.length, 3);
    assert.ok(keyed.every((r) => r.withKey && r.keyOk));
    assert.ok(s.requests.filter((r) => r.path === '/api/health').every((r) => !r.withKey));
  });

  test('no key (or an unusable one): nothing is sent; a key OpenWA refuses (401): failed, nothing went out', async () => {
    const s = await fakeServer();
    const none = client(s, {
      apiKey: () => {
        throw new Error('no secret file');
      },
    });
    assert.deepEqual(await none.sendText(DM, 'x'), UNAVAILABLE);
    assert.deepEqual(await client(s, { apiKey: () => 'short' }).sendText(DM, 'x'), UNAVAILABLE);
    assert.deepEqual(await client(s, { apiKey: () => `bad key ${'x'.repeat(20)}` }).sendText(DM, 'x'), UNAVAILABLE);
    assert.equal(posts(s).length, 0, 'no send left without a key');
    assert.deepEqual(await client(s, { apiKey: () => 'w'.repeat(20) }).sendText(DM, 'x'), UNAVAILABLE);
    assert.equal(posts(s).length, 1);
    assert.equal(s.wa.sends.length, 0);
    assert.equal(await none.health(), false);
  });
});

describe('sends', () => {
  test('one POST to send-text, link previews off, the stanza key back; a quote is resolved to the OpenWA id inside', async () => {
    const s = await fakeServer();
    const c = client(s);
    const asked = s.wa.receive(DM, { body: 'are you free?' });
    const r = await c.sendText(DM, 'yes', { quoteKey: asked });
    assert.equal(r.status, 'sent');
    assert.match(r.key, MESSAGE_KEY);
    assert.deepEqual(s.wa.sends, [{ op: 'text', chat: DM, key: r.key, text: 'yes', linkPreview: false, quotedKey: asked, outcome: 'sent' }]);
    assert.deepEqual(
      posts(s).map((p) => p.path),
      [`/api/sessions/ottis/messages/send-text`],
    );
    assert.deepEqual(await c.sendText(DM, 'yes', { quoteKey: KEY }), { status: 'failed', code: 'unknown-message' });
    assert.equal(posts(s).length, 1, 'an unknown quote fails before anything is sent');
  });

  test("the quote id sent is exactly the id OpenWA's history gave (its format depends on the engine)", async () => {
    let history = [];
    const bodies = [];
    const raw = await rawServer((req, res, body) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok' });
      if (req.url.includes('/history')) return json(res, 200, history);
      bodies.push(JSON.parse(body));
      return json(res, 201, { messageId: `true_${DM}_${'FD'}${'0'.repeat(13)}9` });
    });
    const c = client(raw, { requireFakeMarker: false });
    for (const id of [`false_${DM}_${KEY}`, `false_${GROUP}_${KEY}_${MEMBER}`, KEY]) {
      history = [{ id: `false_${DM}_${'FB'}${'0'.repeat(13)}1`, type: 'text', body: 'other' }, { id, type: 'text', body: 'that one' }];
      assert.equal((await c.sendText(DM, 'yes', { quoteKey: KEY })).status, 'sent', id);
      assert.deepEqual(bodies.at(-1), { chatId: DM, text: 'yes', linkPreview: false, quotedMessageId: id });
    }
  });

  test('the fake refuses a quotedMessageId it cannot resolve exactly with a 404, and sends nothing', async () => {
    const s = await fakeServer();
    const asked = s.wa.receive(DM, { body: 'q' });
    const sendText = (body) =>
      fetch(`${s.url}/api/sessions/ottis/messages/send-text`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': FAKE_API_KEY }, body: JSON.stringify(body) });
    for (const quotedMessageId of [asked, `false_${DM}_${KEY}`, `true_${DM}_${asked}`]) {
      assert.equal((await sendText({ chatId: DM, text: 'x', quotedMessageId })).status, 404, quotedMessageId);
    }
    assert.equal((await sendText({ chatId: '00000000009@c.us', text: 'x' })).status, 404, 'a chat the fake does not have');
    assert.ok(s.wa.sends.every((x) => x.key === null));
    assert.deepEqual(s.wa.history(DM, 100).length, 1);
  });

  test('failed only when nothing went out; unknown when it may have; never retried', async () => {
    const s = await fakeServer();
    const c = client(s, { timeouts: { ...FAST, send: 300 } });
    const cases = [
      [{ mode: 'before' }, UNAVAILABLE, false],
      [{ mode: 'after' }, { status: 'unknown' }, true],
      [{ mode: 'after', as: 'drop' }, { status: 'unknown' }, true],
      [{ mode: 'after', as: 'garbage' }, { status: 'unknown' }, true],
      [{ mode: 'delay', ms: 1500 }, { status: 'unknown' }, true],
    ];
    for (const [plan, expected, delivered] of cases) {
      s.wa.failNext(plan);
      const before = posts(s).length;
      assert.deepEqual(await c.sendText(DM, `plan ${JSON.stringify(plan)}`), expected, JSON.stringify(plan));
      assert.equal(posts(s).length, before + 1, `one request, no retry: ${JSON.stringify(plan)}`);
      assert.equal(s.wa.sends.at(-1).key !== null, delivered, JSON.stringify(plan));
    }
  });

  test('no connection: failed, since nothing reached anyone (with or without the marker check)', async () => {
    const port = await closedPort();
    for (const requireFakeMarker of [true, false]) {
      const c = createOpenWaClient({ baseUrl: `http://127.0.0.1:${port}`, session: 'ottis', apiKey: () => FAKE_API_KEY, requireFakeMarker, timeouts: FAST });
      assert.deepEqual(await c.sendText(DM, 'x'), UNAVAILABLE);
      assert.equal(await c.health(), false);
    }
  });

  test('over https, connected means the TLS handshake is done: a handshake that fails is failed, not unknown', async () => {
    const plain = await rawServer((req, res) => json(res, 201, { messageId: KEY }));
    const c = createOpenWaClient({ baseUrl: plain.url.replace('http:', 'https:'), session: 'ottis', apiKey: () => FAKE_API_KEY, requireFakeMarker: false, timeouts: FAST });
    assert.deepEqual(await c.sendText(DM, 'x'), UNAVAILABLE);
    assert.deepEqual(plain.hits, [], 'no request was ever read');
  });

  test('only the 4xx OpenWA uses to say nothing was sent are failed, each with its code; every other status is unknown', async () => {
    let status = 400;
    const raw = await rawServer((req, res) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok' });
      if (req.url.includes('/history')) return json(res, 200, [{ id: `false_${DM}_${KEY}`, type: 'text', body: 'q' }]);
      return json(res, status, { message: 'no' });
    });
    const c = client(raw, { requireFakeMarker: false });
    const pdf = { bytes: new Uint8Array([1]), mime: 'application/pdf' };
    for (const [code, expected] of [
      [400, 'rejected'],
      [401, 'unavailable'],
      [403, 'unavailable'],
      [404, 'unknown-chat'],
      [409, 'unavailable'],
      [413, 'rejected'],
      [422, 'rejected'],
      [429, 'rate-limited'],
    ]) {
      status = code;
      assert.deepEqual(await c.sendText(DM, 'x'), failedWith(expected), String(code));
      assert.deepEqual(await c.sendFile(DM, pdf), failedWith(expected), String(code));
    }
    status = 404;
    assert.deepEqual(await c.sendText(DM, 'x', { quoteKey: KEY }), failedWith('unknown-message'), 'a 404 when the send names a message');
    assert.deepEqual(await c.forward({ from: DM, to: GROUP, key: KEY }), failedWith('unknown-message'));
    for (const code of [402, 405, 408, 410, 418, 425, 499, 500, 502, 503, 504]) {
      status = code;
      assert.deepEqual(await c.sendText(DM, 'x'), { status: 'unknown' }, String(code));
    }
  });

  test('a 5xx is unknown; a redirect is not followed', async () => {
    const raw = await rawServer((req, res) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok', ottisFake: FAKE_MARKER });
      if (req.url.endsWith('/send-text')) {
        res.writeHead(302, { location: `${raw.url}/elsewhere` });
        return res.end();
      }
      if (req.url.endsWith('/send-document')) return json(res, 503, { message: 'busy' });
      return json(res, 404, {});
    });
    const c = client(raw);
    assert.deepEqual(await c.sendText(DM, 'x'), { status: 'unknown' });
    assert.deepEqual(await c.sendFile(DM, { bytes: new Uint8Array([1]), mime: 'application/pdf' }), { status: 'unknown' });
    assert.ok(!raw.hits.some((h) => h.includes('elsewhere')));
  });

  test('ids that are not valid never reach a URL: nothing at all is requested', async () => {
    const s = await fakeServer();
    const c = client(s);
    for (const bad of ['../../api/sessions/ottis/messages/send-text', `${DM}/../x`, 'a@c.us', `${DM}?x=1`, `${DM}#x`, '%2e%2e@c.us']) {
      assert.deepEqual(await c.sendText(bad, 'x'), { status: 'failed', code: 'invalid-input' });
      assert.deepEqual(await c.forward({ from: bad, to: DM, key: KEY }), { status: 'failed', code: 'invalid-input' });
      assert.deepEqual(await c.forward({ from: DM, to: bad, key: KEY }), { status: 'failed', code: 'invalid-input' });
      await rejectsWith(c.messages(bad), 'invalid-input');
      await rejectsWith(c.downloadMedia(bad, KEY), 'invalid-input');
    }
    await rejectsWith(c.downloadMedia(DM, '../media'), 'invalid-input');
    assert.deepEqual(s.requests, []);
  });

  test('files: images by send-image, the rest by send-document with a name; forward resolves the key in the source chat', async () => {
    const s = await fakeServer();
    const c = client(s);
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await c.sendFile(DM, { bytes: png, mime: 'image/png' }, { caption: 'the chart' })).status, 'sent');
    assert.equal((await c.sendFile(DM, { bytes: new Uint8Array([1, 2, 3]), mime: 'application/pdf' }, { name: 'notes.pdf' })).status, 'sent');
    assert.deepEqual(
      posts(s).map((p) => p.path.split('/').at(-1)),
      ['send-image', 'send-document'],
    );
    assert.deepEqual(
      s.wa.sends.map(({ op, mime, name, caption, size }) => ({ op, mime, name, caption, size })),
      [
        { op: 'image', mime: 'image/png', name: undefined, caption: 'the chart', size: 4 },
        { op: 'document', mime: 'application/pdf', name: 'notes.pdf', caption: undefined, size: 3 },
      ],
    );
    const photo = s.wa.receive(DM, { type: 'image', body: 'look', media: { bytes: png, mime: 'image/png' } });
    const r = await c.forward({ from: DM, to: GROUP, key: photo });
    assert.equal(r.status, 'sent');
    assert.deepEqual(s.wa.sends.at(-1), { op: 'forward', chat: GROUP, key: r.key, fromChat: DM, forwardedKey: photo, outcome: 'sent' });
    assert.deepEqual(await c.downloadMedia(GROUP, r.key), { bytes: Buffer.from(png), mime: 'image/png' });
    assert.deepEqual(await c.forward({ from: DM, to: GROUP, key: KEY }), failedWith('unknown-message'));
    const other = '00000000009@c.us';
    assert.deepEqual(await c.sendText(other, 'x'), failedWith('unknown-chat'), 'a chat the fake does not have');
    assert.deepEqual(await c.forward({ from: other, to: GROUP, key: photo }), failedWith('unknown-chat'));
    assert.deepEqual(await c.forward({ from: DM, to: other, key: photo }), failedWith('rejected'), 'a recipient that cannot be addressed (400)');
    const sentDoc = (await c.messages(DM)).find((m) => m.type === 'document');
    assert.deepEqual([sentDoc.mime, sentDoc.filename], ['application/pdf', 'notes.pdf']);
  });
});

describe('reads', () => {
  test('over HTTP they answer exactly as the fake in process does', async () => {
    const s = await fakeServer();
    const png = new Uint8Array([1, 2, 3, 4, 5]);
    const keys = [
      s.wa.receive(GROUP, { body: 'hello all', from: DM, timestamp: 1_700_000_001 }),
      s.wa.receive(GROUP, { body: 'cc', from: MEMBER, mentions: [DM], timestamp: 1_700_000_002 }),
      s.wa.receive(GROUP, { type: 'image', body: 'photo', from: MEMBER, media: { bytes: png, mime: 'image/png' }, timestamp: 1_700_000_003 }),
      s.wa.receive(GROUP, { type: 'document', body: 'JVBERi0x', from: DM, media: { bytes: png, mime: 'application/pdf', filename: 'a.pdf' }, timestamp: 1_700_000_004 }),
    ];
    s.wa.receive(GROUP, { body: 'see above', from: DM, quoteKey: keys[0], isForwarded: true, timestamp: 1_700_000_005 });
    s.wa.receive(DM, { body: 'private', timestamp: 1_700_000_006 });
    const http = client(s);
    const local = createFakeOpenWa(s.wa);
    for (const opts of [{}, { limit: 2 }, { limit: 2, beforeKey: keys[3] }]) {
      assert.deepEqual(await http.messages(GROUP, opts), await local.messages(GROUP, opts), JSON.stringify(opts));
    }
    const all = await http.messages(GROUP);
    assert.equal(all.length, 5);
    assert.deepEqual(all[4].quoted, { key: keys[0], body: 'hello all', author: DM, fromMe: false, type: 'chat' });
    assert.equal(all[4].isForwarded, true);
    assert.deepEqual(all[1].mentions, [DM]);
    assert.equal(all[3].body, '', 'a document body is never read as text');
    assert.deepEqual(await http.chats(), await local.chats());
    assert.deepEqual(await http.downloadMedia(GROUP, keys[2]), await local.downloadMedia(GROUP, keys[2]));
    assert.deepEqual(await http.downloadMedia(GROUP, keys[3]), { bytes: Buffer.from(png), mime: 'application/pdf' });
    await rejectsWith(http.downloadMedia(GROUP, keys[0]), 'unknown-message');
    await rejectsWith(http.messages('00000000009@c.us'), 'unknown-chat');
    await rejectsWith(http.messages(GROUP, { beforeKey: KEY }), 'unknown-message');
    for (let i = 0; i < 100; i++) s.wa.receive(GROUP, { body: `n${i}`, from: MEMBER });
    await rejectsWith(http.messages(GROUP, { beforeKey: keys[0] }), 'out-of-window');
    await rejectsWith(local.messages(GROUP, { beforeKey: keys[0] }), 'out-of-window');
    s.wa.state.healthy = false;
    await rejectsWith(http.messages(GROUP), 'unavailable');
  });

  test('answers are capped: JSON at 2 MiB (a read, and a send that then is unknown), media at 16 MiB', async () => {
    const big = JSON.stringify([{ body: 'x'.repeat(2 * 1024 * 1024) }]);
    const mediaId = `false_${DM}_${KEY}`;
    let mediaMode = 'declared';
    const raw = await rawServer((req, res) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok' });
      if (req.url.startsWith(`/api/sessions/ottis/messages/${encodeURIComponent(GROUP)}/history`)) {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(big)) });
        return res.end(big);
      }
      if (req.url.startsWith(`/api/sessions/ottis/messages/${encodeURIComponent(DM)}/history`)) return json(res, 200, [{ id: mediaId, type: 'image', body: '', media: { mimetype: 'image/png' } }]);
      if (req.url.endsWith('/media')) {
        const cap = 16 * 1024 * 1024;
        if (mediaMode === 'declared') {
          res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(cap + 1) });
          return res.write(Buffer.alloc(1024));
        }
        res.writeHead(200, { 'content-type': 'image/png' });
        const chunk = Buffer.alloc(1024 * 1024);
        for (let i = 0; i < 17; i++) res.write(chunk);
        return res.end();
      }
      if (req.url.endsWith('/send-text')) {
        res.writeHead(201, { 'content-type': 'application/json' });
        return res.end(big);
      }
      return json(res, 404, {});
    });
    const c = client(raw, { requireFakeMarker: false });
    await rejectsWith(c.messages(GROUP), 'unavailable');
    assert.deepEqual(await c.sendText(DM, 'x'), { status: 'unknown' });
    await rejectsWith(c.downloadMedia(DM, KEY), 'unavailable');
    mediaMode = 'chunked';
    await rejectsWith(c.downloadMedia(DM, KEY), 'unavailable');
  });

  test('an OpenWA id from the data is used only when it is one plain segment', async () => {
    const raw = await rawServer((req, res) => {
      if (req.url === '/api/health') return json(res, 200, { status: 'ok' });
      if (req.url.includes('/history')) return json(res, 200, [{ id: `false_${DM}_${KEY}_x/../../../health`, type: 'image', body: '', media: { mimetype: 'image/png' } }]);
      return json(res, 404, {});
    });
    const c = client(raw, { requireFakeMarker: false });
    assert.deepEqual(await c.sendText(DM, 'x', { quoteKey: KEY }), { status: 'failed', code: 'unknown-message' });
    await rejectsWith(c.downloadMedia(DM, KEY), 'unknown-message');
    assert.ok(raw.hits.every((h) => h.startsWith('GET ') && h.includes('/history')), JSON.stringify(raw.hits));
  });
});

describe("the fake's control routes", () => {
  test('plan a failure, add a chat and a message, read the sends, take the fake down', async () => {
    const s = await fakeServer();
    const headers = { 'content-type': 'application/json', 'x-api-key': FAKE_API_KEY };
    const post = (path, body) => fetch(`${s.url}/__fake/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await post('fail', { mode: 'sideways' })).status, 400);
    assert.equal((await post('fail', { mode: 'before' })).status, 200);
    assert.equal((await post('chat', { id: MEMBER, name: 'Fake member' })).status, 200);
    const { key } = await (await post('receive', { chat: MEMBER, body: 'hi Ottis' })).json();
    assert.match(key, MESSAGE_KEY);
    const c = client(s);
    assert.deepEqual(await c.sendText(MEMBER, 'hello', { quoteKey: key }), UNAVAILABLE);
    const sends = await fetch(`${s.url}/__fake/sends`, { headers }).then((r) => r.json());
    assert.equal(sends.length, 1);
    assert.equal(sends[0].key, null);
    assert.equal((await post('state', { healthy: false })).status, 200);
    assert.equal(await c.health(), false);
  });

  test('historyDown fails only the reads of the latest messages: sends and quotes (full-window reads) still work', async () => {
    const s = await fakeServer();
    const headers = { 'content-type': 'application/json', 'x-api-key': FAKE_API_KEY };
    const post = (path, body) => fetch(`${s.url}/__fake/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    const { key } = await (await post('receive', { chat: DM, body: 'hi Ottis' })).json();
    assert.equal((await post('state', { historyDown: true })).status, 200);
    const c = client(s);
    await rejectsWith(c.messages(DM, { limit: 20 }), 'unavailable');
    assert.equal(await c.health(), true);
    assert.equal((await c.sendText(DM, 'hello', { quoteKey: key })).status, 'sent', 'the quote lookup reads the full window');
    assert.equal((await post('state', { historyDown: false })).status, 200);
    assert.ok((await c.messages(DM, { limit: 20 })).length >= 2);
  });

  test('they need the fake key too: without it nothing changes and nothing is shown', async () => {
    const s = await fakeServer();
    for (const key of [undefined, 'w'.repeat(20)]) {
      const headers = { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) };
      for (const [path, body] of [['state', { healthy: false }], ['fail', { mode: 'before' }], ['chat', { id: MEMBER }], ['receive', { chat: DM, body: 'x' }]]) {
        assert.equal((await fetch(`${s.url}/__fake/${path}`, { method: 'POST', headers, body: JSON.stringify(body) })).status, 401, path);
      }
      for (const path of ['sends', 'requests']) assert.equal((await fetch(`${s.url}/__fake/${path}`, { headers })).status, 401, path);
    }
    assert.equal(s.wa.state.healthy, true);
    assert.equal(s.wa.history(DM, 100).length, 0);
    assert.equal(s.wa.chatList(10).length, 2);
    assert.equal((await client(s).sendText(DM, 'x')).status, 'sent', 'no failure was planned');
  });

  test('the request log keeps the last 1000 only', async () => {
    const s = await fakeServer();
    for (let i = 0; i < 11; i++) await Promise.all(Array.from({ length: 100 }, () => fetch(`${s.url}/api/health`).then((r) => r.arrayBuffer())));
    assert.equal(s.requests.length, 1000);
  });
});
