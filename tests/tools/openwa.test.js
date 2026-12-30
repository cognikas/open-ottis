// The OpenWA adapter: checks and normalized shapes, the fake in process, modes, configuration, /healthz. No
// network. Fake ids only; longer ones are built at run time (the privacy guard scans this file).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkFile, checkText, CHAT_ID, MESSAGE_KEY, mediaType, normalizeChat, normalizeMessage, OpenWaError } from '../../tools/openwa/types.ts';
import { createFakeOpenWa, createFakeWhatsApp, FAKE_SELF } from '../../tools/openwa/fake.ts';
import { createOpenWa, describeOpenWa } from '../../tools/openwa/index.ts';
import { liveSendsApproved } from '../../tools/state.ts';
import { ConfigError, loadToolsConfig, openWaApiKey } from '../../tools/config.ts';
import { fakeDb, fakePolicy, startApp } from './helpers.js';

const DM = '000000000000001@lid';
const DM2 = '00000000002@c.us';
const GROUP = '120363000000000001@g.us';
const MEMBER = '000000000000003@lid';
// 'FE': never one of the fake's own keys (they start with 'FA').
const KEY = `FE${'0'.repeat(13)}1`;

const rejectsWith = (p, code) => assert.rejects(p, (err) => err instanceof OpenWaError && err.code === code && !/https?:|x-api-key|\/api\//i.test(err.message));

describe('ids and checks', () => {
  test('chat ids: a person or a group, digits only; anything else is refused before a URL is built', () => {
    // An old group id (<digits>-<digits>@g.us), built here: the privacy guard has no fake shape for one.
    const oldGroup = [`${'0'.repeat(5)}1`, `${'0'.repeat(5)}2`].join('-') + '@g.us';
    for (const id of [DM, DM2, GROUP, MEMBER, oldGroup]) assert.ok(CHAT_ID.test(id), id);
    for (const id of ['', 'status@broadcast', '000001@newsletter', '000001@s.whatsapp.net', 'abc@c.us', `${DM}/x`, `../${DM}`, `${DM}\n`, `${DM}?x=1`, `x${DM}`, '000001@c.us@g.us', `${'1'.repeat(25)}@lid`]) {
      assert.ok(!CHAT_ID.test(id), JSON.stringify(id));
    }
    assert.ok(MESSAGE_KEY.test(KEY));
    for (const k of [KEY.toLowerCase(), 'FA01', `${KEY}${'0'.repeat(30)}`, `${KEY}_x`]) assert.ok(!MESSAGE_KEY.test(k), k);
  });

  test('a send is checked before anything else: text bounds, keys, file bytes, type, name and caption', () => {
    assert.equal(checkText(DM, 'hello', undefined), null);
    for (const [chat, text, quote] of [
      ['nope', 'hi', undefined],
      [DM, '', undefined],
      [DM, '   ', undefined],
      [DM, 'x'.repeat(4097), undefined],
      [DM, 42, undefined],
      [DM, 'hi', 'not-a-key'],
    ]) {
      assert.equal(checkText(chat, text, quote), 'invalid-input');
    }
    const bytes = new Uint8Array([1, 2, 3]);
    assert.equal(checkFile(DM, { bytes, mime: 'application/pdf' }, 'a.pdf', 'see'), null);
    for (const [file, name, caption] of [
      [{ bytes: new Uint8Array(0), mime: 'application/pdf' }, undefined, undefined],
      [{ bytes: 'abc', mime: 'application/pdf' }, undefined, undefined],
      [{ bytes, mime: 'PDF' }, undefined, undefined],
      [{ bytes, mime: 'application/pdf; x=1' }, undefined, undefined],
      [{ bytes, mime: 'application/pdf' }, '../a.pdf', undefined],
      [{ bytes, mime: 'application/pdf' }, 'a\\b.pdf', undefined],
      [{ bytes, mime: 'application/pdf' }, 'a\u0000.pdf', undefined],
      [{ bytes, mime: 'application/pdf' }, 'a\u202e.pdf', undefined],
      [{ bytes, mime: 'application/pdf' }, '..', undefined],
      [{ bytes, mime: 'application/pdf' }, undefined, 'c'.repeat(1025)],
    ]) {
      assert.equal(checkFile(DM, file, name, caption), 'invalid-input', JSON.stringify([name, file.mime]));
    }
    assert.equal(checkFile(DM, { bytes: new Uint8Array(16 * 1024 * 1024 + 1), mime: 'application/pdf' }), 'invalid-input');
  });
});

describe('normalized messages and chats', () => {
  const id = (fromMe, chat, key, author) => `${fromMe}_${chat}_${key}${author ? `_${author}` : ''}`;

  test('a group message: the author is the sender; mentions and the quoted author come from the data', () => {
    const quotedKey = `FB${'0'.repeat(13)}2`;
    const m = normalizeMessage(
      {
        id: id(false, GROUP, KEY, MEMBER),
        from: GROUP,
        author: MEMBER,
        chatId: GROUP,
        body: 'see you at noon',
        type: 'chat',
        timestamp: 1_700_000_000_000,
        fromMe: false,
        mentionedIds: [DM, 'status@broadcast', 7],
        quotedMessage: { id: id(false, GROUP, quotedKey, DM), body: 'when?' },
      },
      GROUP,
    );
    assert.deepEqual(m, {
      key: KEY,
      chat: GROUP,
      sender: MEMBER,
      fromMe: false,
      type: 'chat',
      body: 'see you at noon',
      timestamp: 1_700_000_000,
      quoted: { key: quotedKey, body: 'when?', author: DM, fromMe: false, type: 'chat' },
      mentions: [DM],
      isForwarded: false,
      hasMedia: false,
      mime: null,
      filename: null,
    });
  });

  test("a quote of one's own message says fromMe and names no author; a bare key says neither", () => {
    const own = normalizeMessage({ id: id(false, DM, KEY), from: DM, type: 'text', body: 'ok', quotedMessage: { id: id(true, DM, `FC${'0'.repeat(13)}3`), body: 'sent' } }, DM);
    assert.deepEqual(own.quoted, { key: `FC${'0'.repeat(13)}3`, body: 'sent', author: null, fromMe: true, type: 'chat' });
    const theirs = normalizeMessage({ id: id(true, DM, KEY), from: FAKE_SELF, type: 'text', body: 'ok', fromMe: true, quotedMessage: { id: id(false, DM, `FC${'0'.repeat(13)}4`), body: 'q' } }, DM);
    assert.equal(theirs.quoted.author, DM);
    assert.equal(theirs.fromMe, true);
    const bare = normalizeMessage({ id: KEY, type: 'text', body: 'x', quotedMessage: { id: `FC${'0'.repeat(13)}5`, body: 'y' } }, DM);
    assert.deepEqual(bare.quoted, { key: `FC${'0'.repeat(13)}5`, body: 'y', author: null, fromMe: null, type: 'chat' });
  });

  test('media bodies are never read as text, except an image caption; any truthy isForwarded counts', () => {
    const doc = normalizeMessage({ id: id(false, DM, KEY), type: 'document', body: 'JVBERi0xLjQK...', media: { mimetype: 'Application/PDF; x=1', filename: 'notes.pdf' } }, DM);
    assert.equal(doc.body, '');
    assert.equal(doc.hasMedia, true);
    assert.deepEqual([doc.mime, doc.filename], ['application/pdf', 'notes.pdf'], 'so a file send whose outcome was unknown can be matched');
    const img = normalizeMessage({ id: id(false, DM, KEY), type: 'image', body: 'the receipt', isForwarded: 1 }, DM);
    assert.equal(img.body, 'the receipt');
    assert.equal(img.hasMedia, true);
    assert.equal(img.isForwarded, true);
    assert.deepEqual([img.mime, img.filename], [null, null], 'none given');
    assert.equal(normalizeMessage({ id: id(false, DM, KEY), type: 'image', media: { mimetype: 'text/html<x>', filename: '' } }, DM).mime, null);
  });

  test('a received file name loses its control and format characters (no hidden direction marks reach the model)', () => {
    const name = (filename) => normalizeMessage({ id: id(false, DM, KEY), type: 'document', media: { mimetype: 'application/pdf', filename } }, DM).filename;
    // U+202E (right-to-left override), U+200B, U+2066/U+2069 (isolates), U+FEFF, U+0000, a newline and a tab.
    assert.equal(name('invoice\u202Efdp.exe'), 'invoicefdp.exe');
    assert.equal(name('\u2066re\u200Bport\u2069.pdf\uFEFF'), 'report.pdf');
    assert.equal(name('a\u0000b\nc\td.pdf'), 'abcd.pdf');
    assert.equal(name('notes (v2) señal.pdf'), 'notes (v2) señal.pdf', 'visible characters stay');
    for (const hidden of ['\u202E\u200B', '\n', '', 42]) assert.equal(name(hidden), null, JSON.stringify(hidden));
    assert.equal(name(`${'\u200B'.repeat(300)}${'n'.repeat(300)}`).length, 255, 'capped after stripping');
    assert.equal(normalizeMessage({ id: id(false, DM, KEY), type: 'text', body: 'x'.repeat(70_000) }, DM).body.length, 65536);
  });

  test('entries without a usable key are dropped; chats other than people and groups too', () => {
    for (const raw of [null, 'x', [], { id: 'no-key-here' }, { id: 42 }, { body: 'x' }]) assert.equal(normalizeMessage(raw, DM), null);
    assert.deepEqual(normalizeChat({ id: GROUP, name: 'Fake group', unreadCount: 2, timestamp: 1_700_000_000 }), { chat: GROUP, name: 'Fake group', isGroup: true, unreadCount: 2, timestamp: 1_700_000_000 });
    for (const raw of [{ id: 'status@broadcast' }, { id: '1@newsletter' }, { name: 'x' }]) assert.equal(normalizeChat(raw), null);
  });

  test("media's type: the answer's, unless it only says octet-stream; then the message's; else octet-stream", () => {
    assert.equal(mediaType('image/png', { mimetype: 'image/jpeg' }), 'image/png');
    assert.equal(mediaType('application/octet-stream', { mimetype: 'image/jpeg; x=1' }), 'image/jpeg');
    assert.equal(mediaType('text/html<script>', null), 'application/octet-stream');
    assert.equal(mediaType(undefined, { mimetype: 'BAD' }), 'application/octet-stream');
  });
});

describe('the fake in process', () => {
  const setup = () => {
    const wa = createFakeWhatsApp();
    wa.addChat(DM, 'Fake partner');
    wa.addChat(GROUP, 'Fake group');
    return { wa, openwa: createFakeOpenWa(wa) };
  };

  test('sendText records the send and answers with the stanza key; the message is then in the chat as Ottis', async () => {
    const { wa, openwa } = setup();
    const r = await openwa.sendText(DM, 'hello there');
    assert.equal(r.status, 'sent');
    assert.match(r.key, MESSAGE_KEY);
    assert.deepEqual(wa.sends, [{ op: 'text', chat: DM, key: r.key, text: 'hello there', linkPreview: false, outcome: 'sent' }]);
    const [m] = await openwa.messages(DM);
    assert.equal(m.key, r.key);
    assert.equal(m.fromMe, true);
    assert.equal(m.sender, FAKE_SELF);
  });

  test('a quote is resolved in the chat; an unknown key fails before anything is sent', async () => {
    const { wa, openwa } = setup();
    const asked = wa.receive(DM, { body: 'are you free?' });
    const r = await openwa.sendText(DM, 'yes', { quoteKey: asked });
    assert.equal(r.status, 'sent');
    assert.equal(wa.sends[0].quotedKey, asked);
    const last = (await openwa.messages(DM)).at(-1);
    assert.equal(last.quoted.key, asked);
    assert.equal(last.quoted.body, 'are you free?');
    assert.deepEqual(await openwa.sendText(DM, 'yes', { quoteKey: KEY }), { status: 'failed', code: 'unknown-message' });
    assert.deepEqual(await openwa.sendText(GROUP, 'yes', { quoteKey: asked }), { status: 'failed', code: 'unknown-message' }, 'the key is looked up in that chat only');
    assert.equal(wa.sends.length, 1);
  });

  test('on request: fails before sending; delivers and reports unknown; delivers and answers late', async () => {
    const { wa, openwa } = setup();
    wa.failNext({ mode: 'before' });
    assert.deepEqual(await openwa.sendText(DM, 'one'), { status: 'failed', code: 'unavailable' }, 'the session is not connected (409)');
    assert.equal(wa.sends[0].key, null);
    assert.equal((await openwa.messages(DM)).length, 0);

    wa.failNext({ mode: 'after' });
    assert.deepEqual(await openwa.sendText(DM, 'two'), { status: 'unknown' });
    assert.match(wa.sends[1].key, MESSAGE_KEY);
    assert.equal((await openwa.messages(DM)).at(-1).body, 'two');

    wa.failNext({ mode: 'delay', ms: 60 });
    const started = Date.now();
    const r = await openwa.sendText(DM, 'three');
    assert.equal(r.status, 'sent');
    assert.ok(Date.now() - started >= 50);
    assert.equal((await openwa.sendText(DM, 'four')).status, 'sent', 'a plan is used once');
  });

  test('invalid input fails without a send; when down, sends fail and reads are unavailable', async () => {
    const { wa, openwa } = setup();
    assert.deepEqual(await openwa.sendText('nope', 'x'), { status: 'failed', code: 'invalid-input' });
    for (const bad of [{ from: 'nope', to: GROUP, key: KEY }, { from: DM, to: GROUP }, { from: DM, to: 'nope', key: KEY }, null]) {
      assert.deepEqual(await openwa.forward(bad), { status: 'failed', code: 'invalid-input' }, JSON.stringify(bad));
    }
    assert.deepEqual(await openwa.sendFile(DM, { bytes: new Uint8Array(1), mime: 'x' }), { status: 'failed', code: 'invalid-input' });
    assert.equal(wa.sends.length, 0);
    wa.state.healthy = false;
    assert.equal(await openwa.health(), false);
    assert.deepEqual(await openwa.sendText(DM, 'x'), { status: 'failed', code: 'unavailable' }, 'the session is not connected (409)');
    assert.equal(wa.sends.at(-1).key, null);
    await rejectsWith(openwa.messages(DM), 'unavailable');
    await rejectsWith(openwa.chats(), 'unavailable');
  });

  test('historyDown: only the reads of the latest messages fail; sends, quotes and a before_id page still work', async () => {
    const { wa, openwa } = setup();
    const key = wa.receive(DM, { body: 'hi Ottis' });
    wa.state.historyDown = true;
    await rejectsWith(openwa.messages(DM), 'unavailable');
    await rejectsWith(openwa.messages(DM, { limit: 50 }), 'unavailable');
    assert.equal(await openwa.health(), true);
    assert.equal((await openwa.sendText(DM, 'hello', { quoteKey: key })).status, 'sent', 'the quote lookup reads the full window');
    assert.ok(Array.isArray(await openwa.messages(DM, { beforeKey: key })));
    wa.state.historyDown = false;
    assert.ok((await openwa.messages(DM)).length >= 2);
  });

  test('files: images as images, the rest as documents with a name; forward carries the message and its media', async () => {
    const { wa, openwa } = setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    assert.equal((await openwa.sendFile(DM, { bytes: png, mime: 'image/png' }, { caption: 'the chart' })).status, 'sent');
    assert.equal((await openwa.sendFile(DM, { bytes: new Uint8Array([1, 2]), mime: 'application/pdf' }, { name: 'notes.pdf' })).status, 'sent');
    assert.deepEqual(
      wa.sends.map(({ op, mime, name, caption, size }) => ({ op, mime, name, caption, size })),
      [
        { op: 'image', mime: 'image/png', name: undefined, caption: 'the chart', size: 4 },
        { op: 'document', mime: 'application/pdf', name: 'notes.pdf', caption: undefined, size: 2 },
      ],
    );
    const photo = wa.receive(DM, { type: 'image', body: 'look', media: { bytes: png, mime: 'image/png' } });
    const r = await openwa.forward({ from: DM, to: GROUP, key: photo });
    assert.equal(r.status, 'sent');
    const fwd = (await openwa.messages(GROUP)).at(-1);
    assert.equal(fwd.isForwarded, true);
    assert.equal(fwd.body, 'look');
    assert.deepEqual(await openwa.downloadMedia(GROUP, fwd.key), { bytes: Buffer.from(png), mime: 'image/png' });
    assert.deepEqual(await openwa.forward({ from: DM, to: GROUP, key: KEY }), { status: 'failed', code: 'unknown-message' });
    const doc = wa.receive(DM, { type: 'document', media: { bytes: new Uint8Array([1]), mime: 'application/pdf', filename: 'plan.pdf' } });
    await openwa.forward({ from: DM, to: GROUP, key: doc });
    const fwdDoc = (await openwa.messages(GROUP)).at(-1);
    assert.deepEqual([fwdDoc.mime, fwdDoc.filename], ['application/pdf', 'plan.pdf']);
    const sentDoc = (await openwa.messages(DM)).find((m) => m.type === 'document' && m.fromMe);
    assert.deepEqual([sentDoc.mime, sentDoc.filename], ['application/pdf', 'notes.pdf'], 'a file sent carries its type and name');
  });

  test('a chat the fake does not have refuses the send (as OpenWA): unknown-chat; a forward to one is rejected (400)', async () => {
    const { wa, openwa } = setup();
    assert.deepEqual(await openwa.sendText(DM2, 'hi'), { status: 'failed', code: 'unknown-chat' });
    assert.deepEqual(await openwa.sendFile(DM2, { bytes: new Uint8Array([1]), mime: 'application/pdf' }), { status: 'failed', code: 'unknown-chat' });
    assert.deepEqual(await openwa.sendText(DM2, 'hi', { quoteKey: KEY }), { status: 'failed', code: 'unknown-chat' }, 'the quote lookup finds no chat');
    const asked = wa.receive(DM, { body: 'pass it on' });
    assert.deepEqual(await openwa.forward({ from: DM2, to: GROUP, key: asked }), { status: 'failed', code: 'unknown-chat' });
    assert.deepEqual(await openwa.forward({ from: DM, to: DM2, key: asked }), { status: 'failed', code: 'rejected' });
    assert.ok(wa.sends.every((s) => s.key === null && s.outcome === 'failed'));
    assert.deepEqual(wa.chatList(10).map((c) => c.id).sort(), [DM, GROUP].sort(), 'no chat was made by a send');
  });

  test('messages: oldest first, the last `limit`, or the `limit` before a key; bad reads are typed', async () => {
    const { wa, openwa } = setup();
    const keys = [];
    for (let i = 0; i < 6; i++) keys.push(wa.receive(GROUP, { body: `m${i}`, from: i % 2 ? MEMBER : DM, timestamp: 1_700_000_000 + i }));
    assert.deepEqual((await openwa.messages(GROUP, { limit: 2 })).map((m) => m.body), ['m4', 'm5']);
    assert.deepEqual((await openwa.messages(GROUP, { limit: 2, beforeKey: keys[3] })).map((m) => m.body), ['m1', 'm2']);
    assert.deepEqual((await openwa.messages(GROUP)).map((m) => m.sender), [DM, MEMBER, DM, MEMBER, DM, MEMBER]);
    await rejectsWith(openwa.messages(GROUP, { beforeKey: KEY }), 'unknown-message');
    for (let i = 0; i < 100; i++) keys.push(wa.receive(GROUP, { body: `n${i}`, from: MEMBER }));
    await rejectsWith(openwa.messages(GROUP, { beforeKey: keys[0] }), 'out-of-window');
    await assert.rejects(openwa.messages(GROUP, { beforeKey: keys[0] }), /last 100 messages/);
    assert.equal((await openwa.messages(GROUP, { limit: 1, beforeKey: keys[6] })).length, 0, 'the oldest within the window has none before it');
    await rejectsWith(openwa.messages(DM2), 'unknown-chat');
    await rejectsWith(openwa.messages('nope'), 'invalid-input');
    for (const limit of [0, 101, 1.5, '5']) await rejectsWith(openwa.messages(GROUP, { limit }), 'invalid-input');
    await rejectsWith(openwa.downloadMedia(GROUP, keys[0]), 'unknown-message');
  });

  test('chats: people and groups, most recent first, normalized', async () => {
    const { wa, openwa } = setup();
    wa.receive(DM, { body: 'old', timestamp: 1_700_000_000 });
    wa.receive(GROUP, { body: 'new', from: MEMBER, timestamp: 1_700_000_100 });
    assert.deepEqual(await openwa.chats(), [
      { chat: GROUP, name: 'Fake group', isGroup: true, unreadCount: 1, timestamp: 1_700_000_100 },
      { chat: DM, name: 'Fake partner', isGroup: false, unreadCount: 1, timestamp: 1_700_000_000 },
    ]);
    assert.equal((await openwa.chats({ limit: 1 })).length, 1);
    await rejectsWith(openwa.chats({ limit: 201 }), 'invalid-input');
  });
});

describe('modes', () => {
  test('fake without a URL is the fake in process: it answers without any network', async () => {
    const openwa = createOpenWa({ mode: 'fake', url: null, session: 'ottis' }, { apiKey: () => assert.fail('the real key is never read in fake mode') });
    assert.equal(await openwa.health(), true);
    // The service's fake starts with no chats, so it refuses every send until a chat is added.
    assert.deepEqual(await openwa.sendText(DM, 'hi'), { status: 'failed', code: 'unknown-chat' });
    assert.equal(describeOpenWa({ mode: 'fake', url: null, session: 'ottis' }), 'OpenWA fake (in process)');
    assert.throws(() => createOpenWa({ mode: 'live', url: null, session: 'ottis' }, { apiKey: () => 'x' }), /URL/);
    assert.throws(() => createOpenWa({ mode: 'shadow', url: null, session: 'ottis' }, { apiKey: () => 'x' }), /shadow mode needs the OpenWA URL/);
    assert.equal(describeOpenWa({ mode: 'shadow', url: 'http://openwa:2785', session: 'ottis' }), 'OpenWA shadow (live reads, sends drafted)');
    assert.equal(describeOpenWa({ mode: 'live', url: 'http://openwa:2785', session: 'ottis' }), 'OpenWA live');
  });

  test('live sends are approved only by a date in ottistools_state; anything else, or a failed read, is no', async () => {
    const f = fakeDb();
    const db = () => f.db;
    assert.equal(await liveSendsApproved(db), false);
    f.docs('ottistools_state').push({ _id: 'state', running: true, liveSendsApprovedAt: null });
    assert.equal(await liveSendsApproved(db), false);
    f.docs('ottistools_state')[0].liveSendsApprovedAt = '2026-12-09T00:00:00Z';
    assert.equal(await liveSendsApproved(db), false, 'a string is not a date');
    f.docs('ottistools_state')[0].liveSendsApprovedAt = new Date('invalid');
    assert.equal(await liveSendsApproved(db), false);
    f.docs('ottistools_state')[0].liveSendsApprovedAt = new Date('2026-12-09T00:00:00Z');
    assert.equal(await liveSendsApproved(db), true);
    f.state.down = true;
    assert.equal(await liveSendsApproved(db), false, 'fail closed');
  });
});

describe('configuration of OpenWA', () => {
  const ENV = { OTTIS_TOOLS_PORT: '4785', OTTIS_TOOLS_MONGO_URL: 'mongodb://mongo:27017/?directConnection=true' };
  const sources = ({ env = {}, secrets = {}, dotenv = null } = {}) => {
    const reads = [];
    return {
      reads,
      env: { ...ENV, ...env },
      secret: (name) => (reads.push(name), secrets[name] ?? null),
      dotenv: (keys) => (dotenv ? Object.fromEntries(keys.map((k) => [k, dotenv[k]])) : null),
    };
  };
  const cfg = (env, dotenv) => loadToolsConfig(sources({ env, dotenv })).openwa;

  test('fake by default, in process, session ottis; the real OpenWA URL is ignored in fake mode', () => {
    assert.deepEqual({ ...cfg({}) }, { mode: 'fake', url: null, session: 'ottis' });
    assert.deepEqual({ ...cfg({ OTTIS_OPENWA_URL: 'http://openwa:2785' }) }, { mode: 'fake', url: null, session: 'ottis' });
    assert.equal(cfg({ OTTIS_OPENWA_FAKE_URL: 'http://127.0.0.1:4799/' }).url, 'http://127.0.0.1:4799');
    assert.equal(cfg({}, { OTTIS_OPENWA_MODE: 'fake', OTTIS_OPENWA_SESSION: 'ottis-two' }).session, 'ottis-two');
    assert.ok(Object.isFrozen(loadToolsConfig(sources()).openwa));
  });

  test('other modes are refused; live needs a plain origin', () => {
    for (const mode of ['Live', 'LIVE', 'real', 'fake ', 'Shadow']) assert.throws(() => cfg({ OTTIS_OPENWA_MODE: mode }), ConfigError, mode);
    assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'live' }), /OTTIS_OPENWA_URL must be set in live mode/);
    assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'live', OTTIS_OPENWA_URL: 'http://openwa:2785', OTTIS_TOOLS_DB: 'ottis_test' }), /only on the ottis database/, 'test users can write ottistools_state there');
    assert.equal(cfg({ OTTIS_TOOLS_DB: 'ottis_test' }).mode, 'fake');
    assert.deepEqual({ ...cfg({ OTTIS_OPENWA_MODE: 'live', OTTIS_OPENWA_URL: 'http://openwa:2785' }) }, { mode: 'live', url: 'http://openwa:2785', session: 'ottis' });
    for (const url of ['http://user:pw@openwa:2785', 'http://openwa:2785/api', 'http://openwa:2785/?x=1', 'ftp://openwa', 'http://openwa:99999', 'http://-openwa', 'openwa:2785', 'http://open wa']) {
      assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'live', OTTIS_OPENWA_URL: url }), ConfigError, url);
      assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'shadow', OTTIS_OPENWA_URL: url }), ConfigError, url);
      assert.throws(() => cfg({ OTTIS_OPENWA_FAKE_URL: url }), ConfigError, url);
    }
    for (const session of ['-x', 'a/b', 'a b', '..', 'x'.repeat(65)]) assert.throws(() => cfg({ OTTIS_OPENWA_SESSION: session }), ConfigError, session);
  });

  test('shadow (phase 3): accepted with OTTIS_OPENWA_URL on the ottis database; refused on ottis_test and without the URL', () => {
    const shadow = { OTTIS_OPENWA_MODE: 'shadow', OTTIS_OPENWA_URL: 'http://openwa:2785/' };
    assert.deepEqual({ ...cfg(shadow) }, { mode: 'shadow', url: 'http://openwa:2785', session: 'ottis' });
    assert.deepEqual({ ...cfg({ ...shadow, OTTIS_TOOLS_DB: 'ottis' }) }, { mode: 'shadow', url: 'http://openwa:2785', session: 'ottis' });
    assert.equal(cfg({ OTTIS_OPENWA_URL: shadow.OTTIS_OPENWA_URL }, { OTTIS_OPENWA_MODE: 'shadow' }).mode, 'shadow', 'the mode from .env too');
    assert.throws(() => cfg({ ...shadow, OTTIS_TOOLS_DB: 'ottis_test' }), (err) => err instanceof ConfigError && /OTTIS_OPENWA_MODE=shadow runs only on the ottis database, never ottis_test/.test(err.message));
    assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'shadow' }), (err) => err instanceof ConfigError && /OTTIS_OPENWA_URL must be set in shadow mode/.test(err.message));
    assert.throws(() => cfg({ OTTIS_OPENWA_MODE: 'shadow', OTTIS_OPENWA_FAKE_URL: 'http://127.0.0.1:4799' }), /OTTIS_OPENWA_URL must be set/, "the fake's URL is not OpenWA's");
    assert.ok(Object.isFrozen(cfg(shadow)));
  });

  test("OpenWA's key: the secret first, then .env; printable, 16 characters or more; read each time, never echoed", () => {
    const fakeKey = `fake-openwa-key-${'q'.repeat(8)}`;
    const src = sources({ secrets: { openwa_api_key: fakeKey } });
    assert.equal(openWaApiKey(src), fakeKey);
    assert.equal(openWaApiKey(src), fakeKey);
    assert.deepEqual(src.reads, ['openwa_api_key', 'openwa_api_key']);
    assert.equal(openWaApiKey(sources({ dotenv: { OTTIS_OPENWA_API_KEY: fakeKey } })), fakeKey);
    for (const bad of ['short', `${fakeKey} x`, `${fakeKey}\n`]) {
      assert.throws(
        () => openWaApiKey(sources({ secrets: { openwa_api_key: bad } })),
        (err) => err instanceof ConfigError && /openwa_api_key/.test(err.message) && !err.message.includes(bad.trim()),
      );
    }
    assert.throws(() => openWaApiKey(sources()), ConfigError);
  });
});

describe('/healthz answers through the adapter', () => {
  test("ok when Mongo answers, the policy is loaded and the fake answers; 'unavailable' when the fake is down", async () => {
    const wa = createFakeWhatsApp();
    const up = await startApp({ openwa: createFakeOpenWa(wa) });
    try {
      assert.deepEqual(await up.request({ path: '/healthz' }).then((r) => [r.status, r.text]), [200, 'ok']);
    } finally {
      await up.close();
    }
    wa.state.healthy = false;
    const down = await startApp({ openwa: createFakeOpenWa(wa), policy: fakePolicy(true) });
    try {
      assert.deepEqual(await down.request({ path: '/healthz' }).then((r) => [r.status, r.text]), [503, 'unavailable']);
    } finally {
      await down.close();
    }
  });
});
