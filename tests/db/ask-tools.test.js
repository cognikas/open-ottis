// ask_carlos and the approval flow (docs/phase-2b.md §5.4, §5.6, §6.2, §7) on ottis_test, through /tools/v1/call and the real intake.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
import { sendHandlers } from '../../tools/handlers/send.ts';
import { askForSession, askHandlers, createAsks } from '../../tools/handlers/ask.ts';
import { apikeyDoc, HASH_KEY, HOSTS, RAW, send } from '../tools/helpers.js';
import { waMsg } from '../tools/events-helpers.js';
import { sendPolicyDocs, WA } from '../tools/send-helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const HOUR = 60 * 60 * 1000;

/** The most recent 10:00 local time (15:00 UTC): no send is held by quiet hours, whatever hour the tests run. */
function daytime() {
  const now = new Date();
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 15);
  return new Date(at <= now.getTime() ? at : at - 24 * HOUR);
}

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

describe('ask_carlos, questions and answers on ottis_test (B9)', { skip: SKIP }, () => {
  let admin;
  let adb;
  let clock;
  let app;
  const secs = (d) => Math.floor(d.getTime() / 1000);
  const coll = (name) => adb.collection(name);

  /** The service with the real intake and the send and ask handlers on a fake WhatsApp. */
  async function makeApp(dbFn) {
    const raise = alertRaiser(dbFn, () => clock);
    const audit = auditWriter(dbFn);
    const policy = createPolicyHolder({ db: dbFn, raise, now: () => clock });
    await policy.start();
    assert.equal(policy.state().ok, true, 'the send fixture policy loads');
    const wa = createFakeWhatsApp({ now: () => clock.getTime() });
    for (const c of policy.state().snapshot.directory.chats) for (const w of c.waIds) wa.addChat(w, c.name);
    const openwa = createFakeOpenWa(wa);
    const asks = createAsks({ db: dbFn, openwa, mode: 'fake', raise, audit, policy, hashKey: () => HASH_KEY, now: () => clock });
    const evs = createEvents({ db: dbFn, policy, raise, audit, hashKey: () => HASH_KEY, now: () => clock, matchQuestion: asks.matchQuestion, mode: 'fake', openwa });
    const gate = createTokenGate({ db: dbFn, audit, raise, now: () => clock.getTime() });
    const handlers = { ...sendHandlers({ db: dbFn, openwa, mode: 'fake', raise, onAsk: asks.onAsk, now: () => clock }), ...askHandlers({ db: dbFn, openwa, mode: 'fake', raise, now: () => clock }) };
    const toolsApp = createToolsApp({ hosts: HOSTS, db: dbFn, policy, gate, audit, raise, hashKey: () => HASH_KEY, openwa, events: evs.hooks, handlers, routes: evs.routes, now: () => clock });
    const server = createServer(toolsApp.handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const post = (path, body) => send(port, { method: 'POST', path: `/tools/v1/${path}`, token: RAW.loop, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return {
      wa,
      intake: evs.intake,
      sweep: asks.sweep,
      session: (input) => askForSession({ db: dbFn, openwa, mode: 'fake', raise, now: () => clock }, { policy: policy.state().snapshot, now: clock, ...input }),
      take: () => post('events/take'),
      call: (eventId, toolUseId, name, input) => post('call', { event_id: eventId, tool_use_id: toolUseId, name, input }),
      close: async () => {
        await asks.sweep.stop();
        await evs.intake.stop();
        await new Promise((r) => server.close(r));
      },
    };
  }

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    adb = admin.db(TEST_DB);
    assert.equal(adb.databaseName, 'ottis_test'); // before any write
    await adb.dropDatabase();
    await migrate(adb);
    const docs = sendPolicyDocs();
    await adb.collection('rules').deleteMany({});
    for (const [c, list] of Object.entries(docs)) if (list.length) await adb.collection(c).insertMany(list);
    const carlosId = new ObjectId();
    const ownerId = new ObjectId();
    const user = (id, over) => ({ _id: id, email: `fake-${id.toHexString()}@example.test`, name: 'Fake user', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: new Date(), updatedAt: new Date(), ...over });
    await adb.collection('betterauth_user').insertMany([user(carlosId, { ottisCarlos: true }), user(ownerId)]);
    await adb.collection('betterauth_apikey').insertOne(apikeyDoc(RAW.loop, 'loop', { _id: ownerId }));
    clock = daytime();
    app = await makeApp(() => adb);
  });

  after(async () => {
    await app?.close();
    if (adb) {
      assert.equal(adb.databaseName, 'ottis_test');
      await adb.dropDatabase();
    }
    await admin?.close();
  });

  beforeEach(async () => {
    const list = ['events', 'ottistools_actions', 'ottistools_questions', 'ottistools_approvals', 'ottistools_talk', 'ottistools_inbox', 'ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts', 'ottismanager_presence'];
    for (const c of list) await coll(c).deleteMany({});
    await coll('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } });
    clock = daytime();
    app.wa.sends.length = 0;
  });

  /** A message in the fake WhatsApp, injected and taken in; the intake outcome and the event id. */
  async function arrive({ chat, from, body, quote = null }) {
    const ts = secs(clock) - 5;
    const key = app.wa.receive(chat, { from, body, timestamp: ts });
    const msg = waMsg({ chat, sender: from, key, body, ts, ...(quote ? { quotedMessage: { id: `true_${chat}_${quote}`, type: 'chat', body: '[the question]' } } : {}) });
    const [r] = await injectMessages(adb, [{ msg }], { now: clock });
    assert.equal(r.woken, true, JSON.stringify(r));
    return { id: r.eventId, key };
  }
  /** A partner's message the loop has taken: the event its tools run under. */
  async function taken(chat = WA.group, body = 'Ottis, can you check the fake invoice?') {
    const ev = await arrive({ chat, from: WA.partner, body });
    assert.equal(await app.intake.processOne(ev.id), 'queued');
    assert.equal((await app.take()).json.event_id, ev.id);
    return ev;
  }
  const toCarlos = () => app.wa.sends.find((x) => x.chat === WA.carlos);

  test('ask_carlos: a question the validator takes; his quoted answer reaches the loop, linked, with answers_question', async () => {
    const ev = await taken();
    const r = await app.call(ev.id, 'toolu_b9ask', 'ask_carlos', { question: 'Should I confirm the fake meeting for Friday?', target_chat_id: 'chat:fake-group' });
    assert.equal(r.json.content.status, 'asked_carlos', JSON.stringify(r.json));
    const q = await coll('ottistools_questions').findOne({ _id: r.json.content.question_id });
    assert.deepEqual([q.status, q.origin, q.eventId, q.targetChatId, q.sentKeys.length], ['open', 'ask', ev.id, 'chat:fake-group', 2]);
    const answer = await arrive({ chat: WA.carlos, from: WA.carlos, body: 'Yes, but say Saturday', quote: toCarlos().key });
    assert.equal(await app.intake.processOne(answer.id), 'queued');
    const doc = await coll('events').findOne({ _id: answer.id });
    assert.deepEqual(doc.links, { questionId: q._id });
    assert.deepEqual([doc.view.answers_question.matched_by, doc.view.answers_question.ref, doc.view.answers_question.target_chat], ['quote', q.ref, { id: 'chat:fake-group', name: 'Fake Group' }]);
    assert.equal(app.wa.sends.length, 2, 'only the question went out');
  });

  test('a code-built question and his yes: two intakes at once send once; handled; audited', async () => {
    const ev = await taken(WA.passallGroup, 'The fake invoice came today.');
    const r = await app.call(ev.id, 'toolu_b9needs', 'send_message', { chat_id: 'chat:fake-passall-group', text: 'Thanks, I will check it.' });
    assert.equal(r.json.content.status, 'asked_carlos', JSON.stringify(r.json));
    const q = await coll('ottistools_questions').findOne({});
    const yes = await arrive({ chat: WA.carlos, from: WA.carlos, body: `${q.ref} yes` });
    const outcomes = await Promise.all([app.intake.processOne(yes.id), app.intake.processOne(yes.id)]);
    assert.ok(outcomes.includes('handled'), JSON.stringify(outcomes));
    const out = app.wa.sends.filter((x) => x.chat === WA.passallGroup);
    assert.deepEqual(out.map((x) => x.text), ['Thanks, I will check it.']);
    const a = await coll('ottistools_actions').findOne({ eventId: ev.id, toolUseId: 'toolu_b9needs' });
    assert.deepEqual([a.status, a.questionId, a.sentKeys], ['sent', q._id, [out[0].key]]);
    const e = await coll('events').findOne({ _id: yes.id });
    assert.deepEqual([e.status, e.links], ['handled', { questionId: q._id }]);
    const audit = await coll('ottistools_audit').findOne({ type: 'action.redecided' });
    assert.deepEqual([audit.by, audit.refId, audit.answerEventId, audit.verdict, audit.outcome], ['question', q._id, yes.id, 'allow', 'ok']);
    const again = await arrive({ chat: WA.carlos2, from: WA.carlos2, body: `${q.ref} yes` });
    assert.equal(await app.intake.processOne(again.id), 'handled');
    assert.equal(app.wa.sends.filter((x) => x.chat === WA.passallGroup).length, 1);
    assert.equal(app.wa.sends.at(-1).text, `Already done: Q-${q.ref} was answered.`);
  });

  test("a session's question: his answer is an inbox item the validator takes; handled; 'Passed to' once", async () => {
    const s = await app.session({ eventId: 'evt:20261209-fakesess01', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?' });
    assert.equal(s.ok, true, JSON.stringify(s));
    const answer = await arrive({ chat: WA.carlos, from: WA.carlos, body: 'Ship it on Friday.', quote: toCarlos().key });
    assert.equal(await app.intake.processOne(answer.id), 'handled');
    const item = await coll('ottistools_inbox').findOne({ sessionId: 'session:fake-builder' });
    assert.deepEqual([item.kind, item.text, item.from, item.questionId], ['reply', 'Ship it on Friday.', { kind: 'carlos-whatsapp' }, s.questionId]);
    assert.deepEqual(app.wa.sends.slice(2).map((x) => [x.chat, x.text]), [[WA.carlos, 'Passed to fake-builder.']]);
  });

  test('Carlos as the actor: an approval under the unique index, the alert and the notice; expired after 24 h, audited', async () => {
    const ev = await arrive({ chat: WA.carlos, from: WA.carlos, body: 'Ottis, tell Fake Watch Group that the fake menu is ready' });
    assert.equal(await app.intake.processOne(ev.id), 'queued');
    assert.equal((await app.take()).json.event_id, ev.id);
    const r = await app.call(ev.id, 'toolu_b9appr', 'send_message', { chat_id: 'chat:fake-watch', text: 'The fake menu is ready.' });
    assert.deepEqual(r.json.content, { status: 'awaiting_approval' }, JSON.stringify(r.json));
    const [p, ...more] = await coll('ottistools_approvals').find().toArray();
    assert.equal(more.length, 0);
    const a = await coll('ottistools_actions').findOne({ eventId: ev.id, toolUseId: 'toolu_b9appr' });
    assert.deepEqual([p.status, p.actionId, p.ruleId, a.status, a.approvalId], ['pending', a._id.toHexString(), 'rule:send.watch-only', 'awaiting-approval', p._id]);
    await assert.rejects(coll('ottistools_approvals').insertOne({ actionId: p.actionId, status: 'pending', at: clock }), (e) => e.code === 11000);
    assert.deepEqual((await coll('ottismanager_alerts').find().toArray()).map((x) => x.type), ['tools.approval-waiting']);
    assert.deepEqual(app.wa.sends.map((x) => [x.chat, x.text]), [
      [WA.carlos, 'An approval waits in the panel.\n\n— Ottis'],
      [WA.carlos2, 'An approval waits in the panel.\n\n— Ottis'],
    ]);
    clock = new Date(clock.getTime() + 24 * HOUR + 60_000);
    assert.equal(await app.sweep.runOnce(), 1);
    assert.deepEqual([(await coll('ottistools_approvals').findOne({})).status, (await coll('ottistools_actions').findOne({ _id: a._id })).status], ['expired', 'expired']);
    assert.ok(await coll('ottistools_audit').findOne({ type: 'approval.expired', approvalId: p._id }), 'the audit took approval.expired');
  });
});
