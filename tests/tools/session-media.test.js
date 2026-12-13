// Files: a session's file post is typed by its bytes only, never goes to the owner's chats, goes through the engine
// like a post, and its upload is kept only while the post may go; relayed media is saved to the store and served
// only through the session's own inbox; the store deletes files older than 14 days.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMediaSweep } from '../../tools/session/media.ts';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { DOCX, FILES, item, NOW, RAW, RAW_ONLY, SESSION, sessionEnv, sessionPolicyDocs, WA, XLSX } from './session-helpers.js';

const DAY = 24 * 60 * 60 * 1000;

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

describe('POST /tools/v1/post-file (6.1)', () => {
  test('each of the five types goes as a file over a route out, with the signature as its caption; the upload is then deleted', async () => {
    await withEnv({}, async (t) => {
      for (const [name, bytes, op] of [
        ['fake plan.pdf', FILES.pdf, 'document'],
        ['fake photo.png', FILES.png, 'image'],
        ['fake photo.JPG', FILES.jpeg, 'image'],
        ['fake notes.docx', DOCX(), 'document'],
        ['fake sheet.xlsx', XLSX(), 'document'],
      ]) {
        const r = await t.postFile({ chat_id: 'chat:fake-group', name }, bytes);
        assert.equal(r.status, 200, `${name}: ${r.text}`);
        assert.equal(r.json.status, 'sent');
        const last = sentTo(t, WA.group).at(-1);
        assert.deepEqual([last.op, last.caption], [op, '(fake-builder)'], name);
        if (op === 'document') assert.equal(last.name, name);
      }
      assert.deepEqual(await filesIn(t.mediaDir), [], 'nothing is kept once sent');
      assert.ok(t.mediaDocs().every((d) => d.kind === 'upload' && d.gone instanceof Date));
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      assert.equal(row.sends[0].op, 'file');
      assert.equal(row.sends[0].mime, 'application/pdf');
      const entry = t.audits.find((a) => a.type === 'session.call' && a.request === 'post-file');
      assert.match(entry.mediaId, /^media:[0-9a-f]{24}$/);
      assert.ok(!JSON.stringify(t.audits).includes('fake plan'), 'no file name in the audit');
    });
  });

  test('the type comes from the bytes only, and the name must end as it does; nothing is stored otherwise', async () => {
    await withEnv({}, async (t) => {
      const text = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, Buffer.from('a fake text file'));
      assert.deepEqual([text.status, text.json.error], [415, 'unsupported-media-type']);
      const html = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.png' }, Buffer.from('<svg onload=alert(1)>'));
      assert.equal(html.status, 415);
      const macro = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.docx' }, Buffer.concat([DOCX().subarray(0, 0)]));
      assert.equal(macro.status, 415, 'empty');
      const renamed = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.png' }, FILES.pdf);
      assert.deepEqual([renamed.status, renamed.json.error], [400, 'invalid-input']);
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.deepEqual(t.events(), []);
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test("never to Carlos's own chats, refused before the file is read", async () => {
    await withEnv({}, async (t) => {
      for (const chat of ['chat:fake-owner-main', 'chat:fake-owner-second']) {
        const r = await t.postFile({ chat_id: chat, name: 'fake.pdf' }, FILES.pdf);
        assert.deepEqual([r.status, r.json.error, r.headers.connection], [403, 'recipient-not-allowed', 'close']);
      }
      assert.deepEqual(await filesIn(t.mediaDir), []);
      assert.deepEqual(t.events(), []);
      assert.equal(t.audits.filter((a) => a.type === 'session.call' && a.status === 403).length, 2);
    });
  });

  test('the query: chat_id and a plain file name, once each, nothing else; the body at most 16 MiB', async () => {
    await withEnv({}, async (t) => {
      for (const q of [
        { chat_id: 'chat:fake-group' },
        { name: 'fake.pdf' },
        { chat_id: 'chat:fake-group', name: 'fake.pdf', more: '1' },
        { chat_id: 'chat:fake-group', name: '../fake.pdf' },
        { chat_id: 'chat:fake-group', name: 'fake\\x.pdf' },
        { chat_id: 'chat:fake-group', name: '.pdf' },
        { chat_id: 'chat:fake-group', name: ' fake.pdf' },
        { chat_id: 'chat:fake-group', name: 'fake\u202e.pdf' },
        { chat_id: 'chat:fake-group', name: `${'f'.repeat(200)}.pdf` },
        { chat_id: 'ref:abcdefabcdef', name: 'fake.pdf' },
      ]) {
        assert.equal((await t.postFile(q, FILES.pdf)).status, 400, JSON.stringify(q).slice(0, 80));
      }
      const twice = await t.request({ method: 'POST', path: '/tools/v1/post-file?chat_id=chat:fake-group&name=a.pdf&name=b.pdf', token: RAW.session, body: FILES.pdf });
      assert.equal(twice.status, 400);
      const big = await t.request({ method: 'POST', path: '/tools/v1/post-file?chat_id=chat:fake-group&name=fake.pdf', token: RAW.session, headers: { 'content-length': String(16 * 1024 * 1024 + 1) }, body: FILES.pdf });
      assert.equal(big.status, 413);
      const unknown = await t.postFile({ chat_id: 'chat:fake-nowhere', name: 'fake.pdf' }, FILES.pdf);
      assert.deepEqual([unknown.status, unknown.json.error], [400, 'unknown-chat']);
      assert.deepEqual(t.events(), []);
    });
  });

  test('without a route out: Carlos is asked; the upload waits for his yes, which sends the file once', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake plan.pdf' }, FILES.pdf);
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.status, 'asked_carlos');
      assert.equal((await filesIn(t.mediaDir)).length, 1, 'kept while it waits');
      const asked = sentTo(t, WA.carlos)[0].text;
      assert.ok(asked.includes('[file] fake plan.pdf'), 'Carlos sees what would go');
      const [q] = t.questions();
      await t.answer(`${q.ref} yes`);
      const sends = sentTo(t, WA.group);
      assert.deepEqual(sends.map((x) => [x.op, x.name]), [['document', 'fake plan.pdf']]);
      assert.deepEqual(await filesIn(t.mediaDir), [], 'deleted once sent');
    });
  });

  test('a file send whose outcome was unknown is found by the one check (its type and name), never sent again', async () => {
    await withEnv({}, async (t) => {
      t.s.wa.failNext({ mode: 'after' });
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake plan.pdf' }, FILES.pdf);
      assert.deepEqual([r.status, r.json.status], [202, 'unknown']);
      assert.deepEqual(await filesIn(t.mediaDir), [], 'never sent again, so not kept');
      const sweep = createSendSweep({ db: () => t.db, openwa: t.s.openwa, raise: async () => true, now: () => t.s.clock.now, directory: () => t.s.dir });
      t.s.clock.now = new Date(NOW.getTime() + 31_000);
      assert.equal(await sweep.runOnce(), 1);
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      assert.deepEqual([row.status, row.sends[0].checked, row.sentKeys.length], ['sent', true, 1]);
      assert.equal(sentTo(t, WA.group).length, 1);
      await sweep.stop();
    });
  });

  test('a stored upload that was changed is not sent', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      const [file] = await filesIn(t.mediaDir);
      await writeFile(join(t.mediaDir, file), Buffer.from('%PDF-1.7 something else'));
      const [q] = t.questions();
      await t.answer(`${q.ref} yes`);
      assert.equal(sentTo(t, WA.group).length, 0);
      assert.equal(t.actions().find((a) => a.toolUseId === 'session-post').code, 'unavailable');
    });
  });
});

describe('media relayed to a session, and GET /tools/v1/media/:id (5.6, 6.1)', () => {
  /** The owner has a document of the fake group relayed to fake-builder (online): the item's media id. */
  async function relayDocument(t, bytes = FILES.pdf) {
    await t.inbox(); // online
    const m = t.s.message(WA.group, { body: '', media: { bytes, mime: 'application/pdf', filename: 'fake plan.pdf' } });
    const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that file to fake-builder', seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const out = await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: SESSION }, ev);
    assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
    return { key: m.key, ev, id: t.items().at(-1).media.id };
  }

  test('the item names the saved media; the session fetches it as an attachment never sniffed', async () => {
    await withEnv({}, async (t) => {
      const { id } = await relayDocument(t);
      const [it] = (await t.inbox('', RAW_ONLY.relay)).json.items;
      assert.deepEqual(it.media, { id, kind: 'file', mime: 'application/pdf', size: FILES.pdf.length, name: 'fake plan.pdf' });
      const r = await t.media(id);
      assert.equal(r.status, 200);
      assert.equal(r.headers['content-type'], 'application/octet-stream');
      assert.equal(r.headers['content-disposition'], 'attachment');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.equal(r.headers['cache-control'], 'no-store');
      assert.equal(r.text, FILES.pdf.toString('utf8'));
      const [doc] = t.mediaDocs();
      assert.deepEqual([doc.kind, doc.chatId, doc.mime, doc.size], ['download', 'chat:fake-group', 'application/pdf', FILES.pdf.length]);
      assert.match(doc.sha256, /^[0-9a-f]{64}$/);
      assert.ok(t.audits.some((a) => a.type === 'session.call' && a.request === 'media' && a.status === 200 && a.mediaId === id));
    });
  });

  test("only media its own inbox names: another session's, an upload, an expired item or an unknown id are 404 alike", async () => {
    await withEnv({}, async (t) => {
      const { id } = await relayDocument(t);
      const mine = t.items().at(-1);
      // Another session's item for the same media: it does not make the media this session's.
      mine.sessionId = 'session:fake-other';
      assert.equal((await t.media(id)).status, 404);
      mine.sessionId = SESSION;
      mine.expiresAt = new Date(NOW.getTime() - 1);
      assert.equal((await t.media(id)).status, 404);
      mine.expiresAt = new Date(NOW.getTime() + DAY);
      assert.equal((await t.media(id)).status, 200);
      // An upload's id, even named by an item, is never served.
      await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      const upload = t.mediaDocs().find((d) => d.kind === 'upload');
      t.items().push(item({ media: { id: upload._id, mime: 'application/pdf', size: 1, name: null } }));
      assert.equal((await t.media(upload._id)).status, 404);
      for (const bad of ['media:ffffffffffffffffffffffff', 'media:xyz', '..%2F..%2Fetc', `media:${'0'.repeat(25)}`]) assert.equal((await t.media(bad)).status, 404, bad);
    });
  });

  test('a stored file that no longer matches its record is not served', async () => {
    await withEnv({}, async (t) => {
      const { id } = await relayDocument(t);
      const doc = t.mediaDocs()[0];
      await writeFile(join(t.mediaDir, doc.file), Buffer.from('%PDF-1.7 changed!'));
      assert.equal((await t.media(id)).status, 404);
      await writeFile(join(t.mediaDir, doc.file), Buffer.alloc(FILES.pdf.length, 0x25)); // the same size
      assert.equal((await t.media(id)).status, 404);
    });
  });

  test('a second relay of the same message reuses the saved file and keeps it 14 days from then', async () => {
    await withEnv({}, async (t) => {
      const first = await relayDocument(t);
      t.s.clock.now = new Date(NOW.getTime() + DAY);
      await t.inbox(); // online again
      const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that file to fake-builder again', seenMore: [{ id: first.key, chatId: 'chat:fake-group' }] });
      const out = await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: first.key, to: SESSION }, ev);
      assert.equal(out.result.content.status, 'sent', JSON.stringify(out.result.content));
      assert.equal(t.mediaDocs().length, 1);
      assert.equal(t.items().at(-1).media.id, first.id);
      assert.equal(+t.mediaDocs()[0].at, NOW.getTime() + DAY);
      assert.equal((await filesIn(t.mediaDir)).length, 1);
    });
  });

  test('a file deleted early is downloaded again under the same id', async () => {
    await withEnv({}, async (t) => {
      const first = await relayDocument(t);
      const [file] = await filesIn(t.mediaDir);
      await writeFile(join(t.mediaDir, file), Buffer.alloc(0));
      // Past the 30-minute duplicate window, and online again.
      t.s.clock.now = new Date(NOW.getTime() + 31 * 60 * 1000);
      await t.inbox();
      const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that file to fake-builder again', seenMore: [{ id: first.key, chatId: 'chat:fake-group' }] });
      const out = await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: first.key, to: SESSION }, ev);
      assert.equal(out.result.content.status, 'sent', JSON.stringify(out.result.content));
      assert.equal(t.mediaDocs().length, 1);
      assert.equal(t.items().at(-1).media.id, first.id);
      assert.deepEqual(await filesIn(t.mediaDir), [t.mediaDocs()[0].file], 'the empty file was replaced');
      assert.equal((await t.media(first.id)).status, 200);
      assert.deepEqual(await readFile(join(t.mediaDir, t.mediaDocs()[0].file)), FILES.pdf);
    });
  });
});

describe('the media sweep (14 days)', () => {
  test("deletes the store's files older than 14 days; newer ones and other names stay", async () => {
    await withEnv({}, async (t) => {
      const old = join(t.mediaDir, 'a'.repeat(32));
      const fresh = join(t.mediaDir, 'b'.repeat(32));
      const other = join(t.mediaDir, 'keep-me.txt');
      for (const p of [old, fresh, other]) await writeFile(p, 'fake');
      const longAgo = new Date(NOW.getTime() - 15 * DAY);
      await utimes(old, longAgo, longAgo);
      await utimes(other, longAgo, longAgo);
      await utimes(fresh, new Date(NOW.getTime() - 13 * DAY), new Date(NOW.getTime() - 13 * DAY));
      const sweep = createMediaSweep({ dir: t.mediaDir, now: () => NOW });
      assert.equal(await sweep.runOnce(), 1);
      assert.deepEqual((await readdir(t.mediaDir)).sort(), ['b'.repeat(32), 'keep-me.txt']);
      await sweep.stop();
    });
  });
});
