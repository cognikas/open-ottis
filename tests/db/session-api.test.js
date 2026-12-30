// The session API (docs/phase-2b.md §6.1 to §6.3) on ottis_test under migration 0007's validators, connected as ottis_tools (insert and update, never remove):
// posts, file posts, ask-carlos, media relays, a post's status, the lookup of Ottis's messages, migration 0008's partial indexes.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MongoClient, ObjectId } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { injectMessages } from '../../scripts/inject-event.mjs';
import { alertRaiser } from '../../tools/alerts.ts';
import { createToolsApp } from '../../tools/app.ts';
import { auditWriter } from '../../tools/audit.ts';
import { createPolicyHolder } from '../../tools/policy.ts';
import { createTokenGate } from '../../tools/tokens.ts';
import { createEvents } from '../../tools/events/index.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { createAsks } from '../../tools/handlers/ask.ts';
import { sessionTextKeys } from '../../tools/session/hidden.ts';
import { saveDownload } from '../../tools/session/media.ts';
import { createSessionApi } from '../../tools/session/routes.ts';
import { apikeyDoc, HASH_KEY, HOSTS, RAW, send } from '../tools/helpers.js';
import { waMsg } from '../tools/events-helpers.js';
import { WA } from '../tools/send-helpers.js';
import { FILES, sessionPolicyDocs } from '../tools/session-helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const DAY = 24 * 60 * 60 * 1000;
const SESSION = 'session:fake-builder';

/** The most recent 10:00 local time (15:00 UTC): no send is held by quiet hours, whatever hour the tests run. */
function daytime() {
  const now = new Date();
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 15);
  return new Date(at <= now.getTime() ? at : at - DAY);
}

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

describe('the session API on ottis_test, as ottis_tools (B10)', { skip: SKIP }, () => {
  let admin;
  let adb;
  let tools = null;
  let toolsSkip = null;
  let clock;
  let app;
  let mediaDir;
  const coll = (name) => adb.collection(name);
  const secs = (d) => Math.floor(d.getTime() / 1000);

  /** The service on the tools user's database: the session API, intake with the matcher, a fake WhatsApp. */
  async function makeApp(dbFn) {
    const raise = alertRaiser(dbFn, () => clock);
    const audit = auditWriter(dbFn);
    const policy = createPolicyHolder({ db: dbFn, raise, now: () => clock });
    await policy.start();
    assert.equal(policy.state().ok, true, 'the session fixture policy loads');
    const wa = createFakeWhatsApp({ now: () => clock.getTime() });
    for (const c of policy.state().snapshot.directory.chats) for (const w of c.waIds) wa.addChat(w, c.name);
    const openwa = createFakeOpenWa(wa);
    const asks = createAsks({ db: dbFn, openwa, mode: 'fake', raise, audit, policy, hashKey: () => HASH_KEY, now: () => clock, mediaDir });
    const evs = createEvents({ db: dbFn, policy, raise, audit, hashKey: () => HASH_KEY, now: () => clock, matchQuestion: asks.matchQuestion, mode: 'fake', openwa });
    const gate = createTokenGate({ db: dbFn, audit, raise, now: () => clock.getTime() });
    const api = createSessionApi({ db: dbFn, openwa, mode: 'fake', policy, audit, raise, hashKey: () => HASH_KEY, onAsk: asks.onAsk, recheck: (a, need) => gate.check(a, need, { count: false }), mediaDir, now: () => clock, pollMs: 20 });
    const toolsApp = createToolsApp({ hosts: HOSTS, db: dbFn, policy, gate, audit, raise, hashKey: () => HASH_KEY, openwa, events: evs.hooks, routes: [...evs.routes, ...api.routes], now: () => clock });
    const server = createServer(toolsApp.handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const json = (method, path, body) => send(port, { method, path: `/tools/v1/${path}`, token: RAW.session, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return {
      wa,
      openwa,
      policy,
      intake: evs.intake,
      post: (body) => json('POST', 'post', body),
      ask: (body) => json('POST', 'ask-carlos', body),
      postStatus: (id) => json('GET', `posts/${id}`),
      inbox: () => json('GET', 'inbox'),
      ack: (ids) => json('POST', 'inbox/ack', { ids }),
      media: (id) => send(port, { method: 'GET', path: `/tools/v1/media/${id}`, token: RAW.session }),
      postFile: (query, bytes) => send(port, { method: 'POST', path: `/tools/v1/post-file?${new URLSearchParams(query)}`, token: RAW.session, body: bytes }),
      close: async () => {
        api.stopReads();
        await asks.sweep.stop();
        await evs.intake.stop();
        await api.stop();
        await new Promise((r) => server.close(r));
      },
    };
  }

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_TOOLS_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    adb = admin.db(TEST_DB);
    assert.equal(adb.databaseName, 'ottis_test'); // before any write
    await adb.dropDatabase();
    await migrate(adb);
    const docs = sessionPolicyDocs({ routeOut: true });
    await adb.collection('rules').deleteMany({});
    for (const [c, list] of Object.entries(docs)) if (list.length) await adb.collection(c).insertMany(list);
    const carlosId = new ObjectId();
    const ownerId = new ObjectId();
    const user = (id, over) => ({ _id: id, email: `fake-${id.toHexString()}@example.test`, name: 'Fake user', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: new Date(), updatedAt: new Date(), ...over });
    await adb.collection('betterauth_user').insertMany([user(carlosId, { ottisCarlos: true }), user(ownerId)]);
    await adb.collection('betterauth_apikey').insertMany([apikeyDoc(RAW.loop, 'loop', { _id: ownerId }), apikeyDoc(RAW.session, 'session', { _id: ownerId })]);
    const password = env.OTTIS_MONGO_TOOLS_PASSWORD;
    if (!password || password.length < 16) toolsSkip = 'OTTIS_MONGO_TOOLS_PASSWORD is not in .env (and mongo-init has not created ottis_tools)';
    else {
      const client = connect('ottis_tools', password);
      try {
        await client.connect();
        await client.db(TEST_DB).collection('ottistools_media').findOne({});
        tools = client;
      } catch {
        await client.close();
        toolsSkip = 'ottis_tools cannot sign in, or has an older role: run mongo-init again';
      }
    }
    mediaDir = await mkdtemp(join(tmpdir(), 'ottis-session-db-'));
    clock = daytime();
    if (tools) app = await makeApp(() => tools.db(TEST_DB));
  });

  after(async () => {
    await app?.close();
    if (adb) {
      assert.equal(adb.databaseName, 'ottis_test');
      await adb.dropDatabase();
    }
    await Promise.all([admin?.close(), tools?.close()]);
    if (mediaDir) await rm(mediaDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    const list = ['events', 'ottistools_actions', 'ottistools_questions', 'ottistools_approvals', 'ottistools_talk', 'ottistools_inbox', 'ottistools_media', 'ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts'];
    for (const c of list) await coll(c).deleteMany({});
    await coll('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } });
    clock = daytime();
    if (app) app.wa.sends.length = 0;
  });

  test('a post over a route out: the event, the action and the audit entry are taken; the event is handled, never queued', async (t) => {
    if (!app) return t.skip(toolsSkip);
    const r = await app.post({ chat_id: 'chat:fake-group', text: 'Fake status: the fake build is green.' });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(app.wa.sends.map((x) => [x.chat, x.text]), [[WA.group, 'Fake status: the fake build is green.\n\n(fake-builder)']]);
    const ev = await coll('events').findOne({ _id: r.json.request_id });
    assert.deepEqual([ev.kind, ev.status, ev.outcome.kind, ev.actor.trust], ['session-request', 'handled', 'acted', 'internal-session']);
    assert.equal(await app.intake.processOne(ev._id), 'skipped', 'intake leaves a handled event alone');
    assert.equal((await coll('events').findOne({ _id: ev._id })).status, 'handled');
    const row = await coll('ottistools_actions').findOne({ eventId: ev._id });
    assert.deepEqual([row.toolUseId, row.status, row.sessionId], ['session-post', 'sent', SESSION]);
    const entry = await coll('ottistools_audit').findOne({ type: 'session.call' });
    assert.deepEqual([entry.request, entry.status, entry.ruleId], ['post', 200, 'rule:send.route-out']);
  });

  test("a file post Carlos is asked about: the upload's record is taken; his yes through intake sends it once, and it is marked gone", async (t) => {
    if (!app) return t.skip(toolsSkip);
    // Fake Passall Group has no route for fake-builder: the rules ask the owner.
    const r = await app.postFile({ chat_id: 'chat:fake-passall-group', name: 'fake plan.pdf' }, FILES.pdf);
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.status, 'asked_carlos');
    const upload = await coll('ottistools_media').findOne({ kind: 'upload' });
    assert.deepEqual([upload.mime, upload.size, upload.sessionId, upload.eventId], ['application/pdf', FILES.pdf.length, SESSION, r.json.request_id]);
    assert.equal((await readdir(mediaDir)).length, 1);
    const q = await coll('ottistools_questions').findOne({ _id: r.json.question_id });
    const ts = secs(clock) - 5;
    const key = app.wa.receive(WA.carlos, { from: WA.carlos, body: `${q.ref} yes`, timestamp: ts });
    const [yes] = await injectMessages(adb, [{ msg: waMsg({ chat: WA.carlos, sender: WA.carlos, key, body: `${q.ref} yes`, ts }) }], { now: clock });
    assert.equal(await app.intake.processOne(yes.eventId), 'handled');
    const out = app.wa.sends.filter((x) => x.chat === WA.passallGroup);
    assert.deepEqual(out.map((x) => [x.op, x.name]), [['document', 'fake plan.pdf']]);
    assert.ok((await coll('ottistools_media').findOne({ _id: upload._id })).gone instanceof Date);
    assert.deepEqual(await readdir(mediaDir), []);
  });

  test('ask-carlos: the limits count on Mongo, and the question is taken', async (t) => {
    if (!app) return t.skip(toolsSkip);
    const qs = Array.from({ length: 10 }, (_, i) => ({ _id: `q:${String(i).padStart(20, '0')}`, ref: 'BCDF', origin: 'session', sessionId: SESSION, status: 'refused', at: new Date(clock.getTime() - 60_000) }));
    await coll('ottistools_questions').insertMany(qs);
    const r = await app.ask({ text: 'May I merge the fake branch today?' });
    assert.equal(r.status, 200, 'refused questions do not count');
    await coll('ottistools_questions').updateMany({ status: 'refused' }, { $set: { status: 'open' } });
    assert.equal((await app.ask({ text: 'May I merge another fake branch today?' })).status, 429);
  });

  test('media relayed to a session: its record is taken; the inbox, the ack and the download run as the tools user', async (t) => {
    if (!app) return t.skip(toolsSkip);
    const db = tools.db(TEST_DB);
    const key = app.wa.receive(WA.group, { from: WA.partner, body: '', timestamp: secs(clock) - 5, media: { bytes: FILES.png, mime: 'image/png' } });
    const saved = await saveDownload({ db, dir: mediaDir }, app.openwa, { chatId: 'chat:fake-group', waId: WA.group, key, name: null, now: clock });
    const again = await saveDownload({ db, dir: mediaDir }, app.openwa, { chatId: 'chat:fake-group', waId: WA.group, key, name: null, now: clock });
    assert.equal(again.id, saved.id, 'the unique (chatId, messageKey) record is reused');
    await db.collection('ottistools_inbox').insertOne({
      _id: `inbox:${'a'.repeat(32)}`,
      sessionId: SESSION,
      kind: 'relay',
      at: clock,
      readAt: null,
      expiresAt: new Date(clock.getTime() + 14 * DAY),
      from: { kind: 'route', routeId: 'route:fake-group--fake-builder' },
      chat: { id: 'chat:fake-group', name: 'Fake Group' },
      sender: { name: 'Fake Partner' },
      time: null,
      text: '',
      media: { id: saved.id, mime: saved.mime, size: saved.size, name: null },
    });
    const page = await app.inbox();
    assert.deepEqual(page.json.items.map((i) => i.media), [{ id: saved.id, kind: 'photo', mime: 'image/png', size: FILES.png.length, name: null }]);
    const got = await app.media(saved.id);
    assert.deepEqual([got.status, got.headers['content-type'], got.headers['content-disposition']], [200, 'application/octet-stream', 'attachment']);
    assert.equal((await app.ack([`inbox:${'a'.repeat(32)}`])).json.acked, 1);
    const item = await coll('ottistools_inbox').findOne({});
    assert.equal(item.expiresAt.getTime(), clock.getTime() + 7 * DAY);
    assert.ok(await coll('ottistools_ratelimit').findOne({ _id: `inbox-read:${SESSION}` }));
  });

  test('two relays of the same message at once: one record, one file (the unique index decides)', async (t) => {
    if (!app) return t.skip(toolsSkip);
    const db = tools.db(TEST_DB);
    const before = new Set(await readdir(mediaDir));
    const key = app.wa.receive(WA.group, { from: WA.partner, body: '', timestamp: secs(clock) - 5, media: { bytes: FILES.png, mime: 'image/png' } });
    const save = () => saveDownload({ db, dir: mediaDir }, app.openwa, { chatId: 'chat:fake-group', waId: WA.group, key, name: null, now: clock });
    const [a, b] = await Promise.all([save(), save()]);
    assert.equal(a.id, b.id);
    const docs = await coll('ottistools_media').find({ messageKey: key }).toArray();
    assert.equal(docs.length, 1);
    const added = (await readdir(mediaDir)).filter((f) => !before.has(f));
    assert.deepEqual(added, [docs[0].file], "the loser's file is removed");
  });

  test("B10 review: a post's status, and the lookup of Ottis's messages with a session's words, as the tools user", async (t) => {
    if (!app) return t.skip(toolsSkip);
    const r = await app.post({ chat_id: 'chat:fake-group', text: 'Fake status: the fake build is green.' });
    assert.deepEqual((await app.postStatus(r.json.request_id)).json, { request_id: r.json.request_id, status: 'sent' });
    assert.equal((await app.postStatus('evt:20261209-fakenone01')).status, 404);
    const asked = await app.ask({ text: 'May I merge the fake branch today?' });
    assert.equal(asked.status, 200, asked.text);
    const q = await coll('ottistools_questions').findOne({ _id: asked.json.question_id });
    const found = await sessionTextKeys(tools.db(TEST_DB), [...q.sentKeys, 'FAKE0000000000000001']);
    assert.deepEqual([...found].sort(), [...q.sentKeys].sort());
  });

  test("migration 0008: the session's post count and the upload sweep run on their partial indexes", async (t) => {
    if (!app) return t.skip(toolsSkip);
    const actions = coll('ottistools_actions');
    const idx = new Map((await actions.indexes()).map((i) => [i.name, i]));
    for (const name of ['sessionId_toolUse_at', 'session_noticeKeys']) assert.deepEqual(idx.get(name)?.partialFilterExpression, { sessionId: { $exists: true } }, name);
    const plan = await actions.find({ sessionId: SESSION, toolUseId: 'session-post', at: { $gt: new Date(clock.getTime() - 60 * 60 * 1000) } }).explain('queryPlanner');
    assert.match(JSON.stringify(plan.queryPlanner.winningPlan), /sessionId_toolUse_at/);
    const media = coll('ottistools_media');
    const mIdx = new Map((await media.indexes()).map((i) => [i.name, i]));
    for (const name of ['uploads_id', 'uploads_sessionId']) assert.deepEqual(mIdx.get(name)?.partialFilterExpression, { kind: 'upload' }, name);
    const sweep = await media.find({ kind: 'upload', gone: { $exists: false }, _id: { $gt: 'media:000000000000000000000000' } }).sort({ _id: 1 }).limit(200).explain('queryPlanner');
    assert.match(JSON.stringify(sweep.queryPlanner.winningPlan), /uploads_id/);
  });
});
