// File review cases: two uploads at a time overall and one per session before a byte is read (else 503); 64 MiB of
// waiting files per session (else 429); the sweep rules for uploads; slots freed or held by leaving clients; file
// names; audit of every media request and refusal; indistinguishable files stay unknown; media served after an ack,
// 404 once swept.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { readdir, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { readCapped } from '../../tools/http.ts';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { CLAIMED_STALE_MS, createMediaSweep, UPLOAD_KEEP_MS } from '../../tools/session/media.ts';
import { createUploadSlots, UPLOAD_WAIT_MAX_BYTES, UPLOADS_AT_ONCE } from '../../tools/session/routes.ts';
import { HOST } from './helpers.js';
import { FILES, NOW, RAW, SESSION, sessionEnv, sessionPolicyDocs, WA } from './session-helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const MiB = 1024 * 1024;

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

const filesIn = async (dir) => (await readdir(dir)).filter((f) => /^[0-9a-f]{32}$/.test(f));
const sentTo = (t, waId) => t.s.wa.sends.filter((x) => x.chat === waId && x.outcome !== 'failed');
const calls = (t, request) => t.audits.filter((a) => a.type === 'session.call' && a.request === request);
const sweepOf = (t) => createMediaSweep({ dir: t.mediaDir, db: () => t.db, now: () => t.s.clock.now });

/** A file post whose body is still coming: its first bytes sent, the rest when `finish` is called. */
function slowUpload(t, query, total = 4096) {
  const req = httpRequest({ host: '127.0.0.1', port: t.port, method: 'POST', path: `/tools/v1/post-file?${new URLSearchParams(query)}`, setHost: false, headers: { host: HOST, authorization: `Bearer ${RAW.session}`, 'content-type': 'application/octet-stream', 'content-length': String(total) } });
  const answer = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString('utf8') || 'null') }));
    });
    req.on('error', reject);
  });
  const head = Buffer.from('%PDF-1.7\n');
  req.write(head);
  return { answer, finish: () => req.end(Buffer.alloc(total - head.length, 0x20)) };
}

async function until(cond) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'in time');
}

describe('uploads at once (S3)', () => {
  test(`${UPLOADS_AT_ONCE} overall, one per session; a slot is freed once, whatever happens`, () => {
    const slots = createUploadSlots();
    const a = slots.take('session:fake-a');
    assert.ok(a);
    assert.equal(slots.take('session:fake-a'), null, 'one per session');
    const b = slots.take('session:fake-b');
    assert.ok(b);
    assert.equal(slots.take('session:fake-c'), null, `${UPLOADS_AT_ONCE} overall`);
    a();
    a(); // twice: still one slot freed
    assert.equal(slots.count(), 1);
    const c = slots.take('session:fake-c');
    assert.ok(c);
    assert.equal(slots.take('session:fake-a'), null);
    b();
    c();
    assert.equal(slots.count(), 0);
  });

  test("a session's second upload while its first is being read: 503 with Retry-After, before a byte of it is read; audited", async () => {
    await withEnv({}, async (t) => {
      const slow = slowUpload(t, { chat_id: 'chat:fake-group', name: 'fake slow.pdf' });
      await until(() => t.api.uploadsOpen() === 1);
      const second = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.deepEqual([second.status, second.json.error, second.headers['retry-after'], second.headers.connection], [503, 'unavailable', '5', 'close']);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      slow.finish();
      const first = await slow.answer;
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.equal(t.api.uploadsOpen(), 0, 'freed');
      assert.deepEqual(calls(t, 'post-file').map((a) => [a.status, a.error]).sort(), [[200, null], [503, 'unavailable']]);
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake again.pdf' }, FILES.pdf)).status, 200, 'and taken again');
    });
  });

  test("a session's waiting files hold at most 64 MiB: 429 before the read, until the oldest is gone at the latest", async () => {
    await withEnv({}, async (t) => {
      const upload = (over) => ({ _id: `media:${new ObjectId().toHexString()}`, chatId: 'chat:fake-group', messageKey: `upload:${new ObjectId().toHexString()}`, mime: 'application/pdf', sha256: '0'.repeat(64), file: '0'.repeat(32), kind: 'upload', name: 'fake.pdf', sessionId: SESSION, eventId: 'evt:20261209-fakeupld01', ...over });
      t.mediaDocs().push(
        upload({ size: UPLOAD_WAIT_MAX_BYTES - 40 * MiB, at: new Date(NOW.getTime() - 60 * 60 * 1000) }),
        upload({ size: 40 * MiB - 10, at: NOW }),
        upload({ size: 30 * MiB, at: NOW, gone: NOW }), // forgotten: not counted
        upload({ size: 30 * MiB, at: NOW, sessionId: 'session:fake-other' }), // another session's
      );
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.deepEqual([r.status, r.json.error, r.headers['retry-after']], [429, 'rate-limited', String((UPLOAD_KEEP_MS - 60 * 60 * 1000) / 1000)]);
      assert.match(r.json.message, /at most 64 MiB may wait/);
      assert.deepEqual(t.events(), []);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.deepEqual(calls(t, 'post-file').map((a) => [a.status, a.error]), [[429, 'rate-limited']]);
      t.mediaDocs()[1].size = 40 * MiB - FILES.pdf.length;
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf)).status, 200, 'exactly 64 MiB may wait');
    });
  });

  test('20 posts in the hour: 429 before the read, audited, nothing stored', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 20; i++) t.actions().push({ _id: new ObjectId(), eventId: `evt:20261209-fakepost${String(i).padStart(2, '0')}`, toolUseId: 'session-post', tool: 'send_message', status: 'sent', at: new Date(NOW.getTime() - 10 * 60 * 1000), sessionId: SESSION });
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.deepEqual([r.status, r.headers['retry-after'], r.headers.connection], [429, String(50 * 60), 'close']);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.deepEqual(calls(t, 'post-file').map((a) => [a.status, a.error]), [[429, 'rate-limited']]);
    });
  });

  test('every refusal before the event is audited: a bad query (400) and a type the bytes do not show (415)', async () => {
    await withEnv({}, async (t) => {
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group' }, FILES.pdf)).status, 400);
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, Buffer.from('a fake text file'))).status, 415);
      assert.deepEqual(calls(t, 'post-file').map((a) => [a.status, a.error, a.eventId]), [
        [400, 'invalid-input', null],
        [415, 'unsupported-media-type', null],
      ]);
      assert.ok(!JSON.stringify(t.audits).includes('fake text'));
    });
  });
});

describe('a client that leaves before its file is read (B10 last round)', () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  test('readCapped gives up at once on a request whose client left while the handler awaited, with or without body bytes', async () => {
    for (const sent of [0, 500]) {
      let got = null;
      const server = createServer(async (req, res) => {
        await wait(100); // the awaits before the read (the token step, the database)
        const started = Date.now();
        const r = await Promise.race([readCapped(req, 16 * MiB), wait(2000).then(() => 'still waiting')]);
        got = { r, ms: Date.now() - started };
        res.end();
      });
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      const s = connect(server.address().port, '127.0.0.1');
      await new Promise((r) => s.once('connect', r));
      s.write(`POST /x HTTP/1.1\r\nHost: h\r\nContent-Length: 1000\r\n\r\n${'a'.repeat(sent)}`);
      await wait(20);
      s.destroy();
      await until(() => got !== null);
      assert.deepEqual(got.r, { ok: false, code: 'bad-request' }, `${sent} bytes sent`);
      assert.ok(got.ms < 500, 'at once');
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });

  test('a client that leaves once its whole body is sent: the slot is held until its post ends, so one post of the session is in flight', async () => {
    let inflight = 0;
    let peak = 0;
    let done = 0;
    const slowSend = (o) => ({
      ...o,
      sendFile: async (...a) => {
        inflight += 1;
        peak = Math.max(peak, inflight);
        try {
          await wait(400); // as a real send of a large file may take
          return await o.sendFile(...a);
        } finally {
          inflight -= 1;
          done += 1;
        }
      },
    });
    await withEnv({ wrapOpenwa: slowSend }, async (t) => {
      const leaving = async (i) => {
        const body = Buffer.concat([FILES.pdf, Buffer.alloc(64 * 1024, 0x20), Buffer.from(String(i))]);
        const s = connect(t.port, '127.0.0.1');
        await new Promise((r) => s.once('connect', r));
        s.on('error', () => {});
        s.write(`POST /tools/v1/post-file?chat_id=chat:fake-group&name=fake${i}.pdf HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${RAW.session}\r\nContent-Type: application/octet-stream\r\nContent-Length: ${body.length}\r\n\r\n`);
        await new Promise((r) => s.write(body, r));
        return s;
      };
      const first = await leaving(1);
      await until(() => inflight === 1);
      first.destroy(); // gone before the answer
      await wait(50);
      assert.equal(t.api.uploadsOpen(), 1, 'still held: its post is in flight');
      const second = await leaving(2);
      await wait(100);
      second.destroy();
      assert.equal(peak, 1, 'the second was not taken while the first was in flight');
      await until(() => done === 1 && t.api.uploadsOpen() === 0);
      assert.deepEqual(t.actions().filter((a) => a.toolUseId === 'session-post').map((a) => a.status), ['sent']);
      assert.equal(calls(t, 'post-file').filter((a) => a.status === 503).length, 1, 'the second was refused, with Retry-After');
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake3.pdf' }, Buffer.concat([FILES.pdf, Buffer.from('3')]))).status, 200, 'freed when the post ended');
    });
  });

  test('a slow database and a client gone after 30 ms: the slot is freed, and the next file post is taken', async () => {
    await withEnv({}, async (t) => {
      const real = t.db.collection;
      // The media collection answers in 100 ms, as Mongo round trips may (the 64 MiB check reads it before the read).
      t.db.collection = (name) => {
        const c = real(name);
        if (name !== 'ottistools_media') return c;
        return { ...c, find: (...a) => ({ toArray: async () => (await wait(100), c.find(...a).toArray()) }) };
      };
      const s = connect(t.port, '127.0.0.1');
      await new Promise((r) => s.once('connect', r));
      s.write(`POST /tools/v1/post-file?chat_id=chat:fake-group&name=fake.pdf HTTP/1.1\r\nHost: ${HOST}\r\nAuthorization: Bearer ${RAW.session}\r\nContent-Type: application/octet-stream\r\nContent-Length: 1000\r\n\r\n`);
      await wait(30);
      s.destroy();
      await wait(300);
      assert.equal(t.api.uploadsOpen(), 0, 'freed');
      t.db.collection = real;
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.equal(r.status, 200, r.text);
      assert.equal(t.api.uploadsOpen(), 0);
    });
  });
});

describe('the upload sweep (S4): an upload is kept only while its post waits, and never 25 hours', () => {
  test('after the question expires', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf)).status, 202);
      await sweepOf(t).runOnce();
      assert.equal((await filesIn(t.mediaDir)).length, 1, 'kept while asked');
      // The expiry pass: the question and its action expire after 24 h.
      t.questions()[0].status = 'expired';
      t.actions().find((a) => a.toolUseId === 'session-post').status = 'expired';
      assert.equal(await sweepOf(t).runOnce(), 1);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.ok(t.mediaDocs()[0].gone instanceof Date);
    });
  });

  test("after a reply that is not a bare no: kept while the post is still asked (6.2), then gone when it expires", async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      const [q] = t.questions();
      const m = await t.answer(`${q.ref} no, not yet`);
      assert.equal(m?.handled, false, 'anything but a bare no goes to the loop as his event (a bare no rejects it: session-no.test.js)');
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      assert.equal(row.status, 'asked');
      await sweepOf(t).runOnce();
      assert.equal((await filesIn(t.mediaDir)).length, 1);
      row.status = 'expired';
      await sweepOf(t).runOnce();
      assert.deepEqual(await filesIn(t.mediaDir), []);
    });
  });

  test('after a hold expires', async () => {
    await withEnv({ running: false }, async (t) => {
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.equal(r.json.status, 'held');
      await sweepOf(t).runOnce();
      assert.equal((await filesIn(t.mediaDir)).length, 1, 'kept while held');
      t.actions().find((a) => a.toolUseId === 'session-post').status = 'expired';
      await sweepOf(t).runOnce();
      assert.deepEqual(await filesIn(t.mediaDir), []);
    });
  });

  test('a late yes waiting for a panel approval: kept past 25 hours; gone once the approval ends, or when its post is not there', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      for (const name of ['fake one.pdf', 'fake two.pdf']) assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name }, Buffer.concat([FILES.pdf, Buffer.from(name)]))).status, 202);
      const [one, two] = t.actions().filter((a) => a.toolUseId === 'session-post');
      // A yes near the end of the question's 24 h, sent for a panel approval that waits up to 24 h more.
      one.status = 'awaiting-approval';
      t.s.clock.now = new Date(NOW.getTime() + UPLOAD_KEEP_MS + 20 * 60 * 60 * 1000);
      assert.equal(await sweepOf(t).runOnce(), 0, 'both still wait (asked, awaiting approval): kept whatever their age');
      assert.equal((await filesIn(t.mediaDir)).length, 2);
      // The 64 MiB cap still bounds them; its Retry-After, past the expected end, asks again in 10 minutes.
      t.mediaDocs()[0].size = UPLOAD_WAIT_MAX_BYTES;
      assert.deepEqual([(await t.postFile({ chat_id: 'chat:fake-group', name: 'fake three.pdf' }, FILES.pdf)).headers['retry-after']], ['600']);
      one.status = 'expired';
      two.eventId = 'evt:20261209-fakegone01'; // its upload's post is not there any more
      assert.equal(await sweepOf(t).runOnce(), 2);
      assert.deepEqual(await filesIn(t.mediaDir), []);
    });
  });

  test('a post row a crash left claimed: its upload is kept for an hour, then gone (it no longer counts toward the 64 MiB)', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      row.status = 'claimed'; // as a crash between the row and the engine would leave it
      t.s.clock.now = new Date(row.at.getTime() + CLAIMED_STALE_MS - 1000);
      assert.equal(await sweepOf(t).runOnce(), 0, 'a fresh claimed row is a post being made');
      t.s.clock.now = new Date(row.at.getTime() + CLAIMED_STALE_MS);
      assert.equal(await sweepOf(t).runOnce(), 1);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.ok(t.mediaDocs()[0].gone instanceof Date);
    });
  });

  test('uploads still needed never hide the ones after them (the sweep reads in pages)', async () => {
    await withEnv({}, async (t) => {
      const asked = 'evt:20261209-fakeasked1';
      t.actions().push({ _id: new ObjectId(), eventId: asked, toolUseId: 'session-post', tool: 'send_message', status: 'asked', at: NOW, sessionId: SESSION });
      const upload = (i, eventId) => ({ _id: `media:${i.toString(16).padStart(24, '0')}`, chatId: 'chat:fake-group', messageKey: `upload:${i}`, mime: 'application/pdf', size: 1, sha256: '0'.repeat(64), at: NOW, file: i.toString(16).padStart(32, '0'), kind: 'upload', name: 'fake.pdf', sessionId: SESSION, eventId });
      for (let i = 1; i <= 450; i++) t.mediaDocs().push(upload(i, asked));
      t.mediaDocs().push(upload(451, 'evt:20261209-fakeended1'));
      assert.equal(await sweepOf(t).runOnce(), 1);
      assert.ok(t.mediaDocs().at(-1).gone instanceof Date);
      assert.equal(t.mediaDocs().filter((d) => d.gone).length, 1);
    });
  });
});

describe('file names: the shared hidden-character rule (B10 review 10)', () => {
  test('a filler, an unassigned code point and a line separator are refused; the slash rules stay', async () => {
    await withEnv({}, async (t) => {
      for (const name of ['inv\u3164oice.pdf', 'inv\u0378oice.pdf', 'fake\u2028plan.pdf', 'fake\u2029plan.pdf', 'fake/plan.pdf', 'fake\\plan.pdf', 'fake\tplan.pdf']) {
        const r = await t.postFile({ chat_id: 'chat:fake-group', name }, FILES.pdf);
        assert.deepEqual([r.status, r.json.error], [400, 'invalid-input'], JSON.stringify(name));
      }
      assert.deepEqual(t.events(), []);
    });
  });

  test('pinned: the Braille blank is refused; an emoji selector after a visible character is taken', async () => {
    await withEnv({}, async (t) => {
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake\u2800plan.pdf' }, FILES.pdf)).status, 400);
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake plan❤️.pdf' }, FILES.pdf);
      assert.equal(r.status, 200, r.text);
      assert.equal(sentTo(t, WA.group)[0].name, 'fake plan❤️.pdf');
    });
  });
});

describe('media requests (B10 review 11), and media after an ack and after the sweep', () => {
  /** The owner has a document of the fake group relayed to fake-builder (online): the item's media id. */
  async function relayDocument(t) {
    await t.inbox();
    const m = t.s.message(WA.group, { body: '', media: { bytes: FILES.pdf, mime: 'application/pdf', filename: 'fake plan.pdf' } });
    const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that file to fake-builder', seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const out = await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: SESSION }, ev);
    assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
    return t.items().at(-1);
  }

  test('each media request is audited with its status: served, unknown, and not an id at all', async () => {
    await withEnv({}, async (t) => {
      const it = await relayDocument(t);
      assert.equal((await t.media(it.media.id)).status, 200);
      assert.equal((await t.media('media:ffffffffffffffffffffffff')).status, 404);
      assert.equal((await t.media('not-a-media-id')).status, 404);
      assert.deepEqual(calls(t, 'media').map((a) => [a.status, a.mediaId ?? null]), [
        [200, it.media.id],
        [404, 'media:ffffffffffffffffffffffff'],
        [404, null],
      ]);
    });
  });

  test('served after the item is acked (kept 7 days); 404 once the sweep deleted the file', async () => {
    await withEnv({}, async (t) => {
      const it = await relayDocument(t);
      assert.equal((await t.ack([it._id])).json.acked, 1);
      assert.equal((await t.media(it.media.id)).status, 200);
      const [file] = await filesIn(t.mediaDir);
      const old = new Date(NOW.getTime() - 15 * DAY);
      await utimes(join(t.mediaDir, file), old, old);
      assert.equal(await createMediaSweep({ dir: t.mediaDir, now: () => t.s.clock.now }).runOnce(), 1);
      assert.equal((await t.media(it.media.id)).status, 404);
    });
  });
});

describe('the unknown-outcome check on a file (B10 review 12, N3)', () => {
  test('two files of one type from one session to one chat (both signed alike): neither is taken for the other; both stay unknown', async () => {
    await withEnv({}, async (t) => {
      for (const [name, extra] of [['fake one.png', 'one'], ['fake two.png', 'two']]) {
        t.s.wa.failNext({ mode: 'after' });
        const r = await t.postFile({ chat_id: 'chat:fake-group', name }, Buffer.concat([FILES.png, Buffer.from(extra)]));
        assert.deepEqual([r.status, r.json.status], [202, 'unknown'], name);
      }
      const sweep = createSendSweep({ db: () => t.db, openwa: t.s.openwa, raise: async () => true, now: () => t.s.clock.now, directory: () => t.s.dir });
      t.s.clock.now = new Date(NOW.getTime() + 31_000);
      await sweep.runOnce();
      const rows = t.actions().filter((a) => a.toolUseId === 'session-post');
      assert.deepEqual(rows.map((r) => [r.status, r.sends[0].status, r.sends[0].checked]), [['unknown', 'unknown', true], ['unknown', 'unknown', true]]);
      await sweep.stop();
    });
  });

  test('two documents told apart by their names: each is found', async () => {
    await withEnv({}, async (t) => {
      for (const name of ['fake one.pdf', 'fake two.pdf']) {
        t.s.wa.failNext({ mode: 'after' });
        assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name }, Buffer.concat([FILES.pdf, Buffer.from(name)]))).json.status, 'unknown');
      }
      const sweep = createSendSweep({ db: () => t.db, openwa: t.s.openwa, raise: async () => true, now: () => t.s.clock.now, directory: () => t.s.dir });
      t.s.clock.now = new Date(NOW.getTime() + 31_000);
      await sweep.runOnce();
      assert.deepEqual(t.actions().filter((a) => a.toolUseId === 'session-post').map((r) => r.status), ['sent', 'sent']);
      await sweep.stop();
    });
  });

  test('an image of the same type with no caption and no name to read: it stays unknown, never sent again and never failed', async () => {
    // OpenWA reads no caption on what it gives back (as it may for an image).
    const noCaptions = (o) => ({ ...o, messages: async (...a) => (await o.messages(...a)).map((m) => ({ ...m, body: '' })) });
    await withEnv({ wrapOpenwa: noCaptions }, async (t) => {
      t.s.wa.failNext({ mode: 'after' });
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake photo.png' }, FILES.png);
      assert.deepEqual([r.status, r.json.status], [202, 'unknown']);
      const sweep = createSendSweep({ db: () => t.db, openwa: t.s.openwa, raise: async () => true, now: () => t.s.clock.now, directory: () => t.s.dir });
      t.s.clock.now = new Date(NOW.getTime() + 31_000);
      await sweep.runOnce();
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      assert.deepEqual([row.status, row.sends[0].status, row.sends[0].checked], ['unknown', 'unknown', true]);
      assert.equal(sentTo(t, WA.group).length, 1, 'never sent again');
      await sweep.stop();
    });
  });
});
