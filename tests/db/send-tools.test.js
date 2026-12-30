// send_message and relay (docs/phase-2b.md §4.4, §5.2 to §5.8) on ottis_test under migration 0007's validators, through /tools/v1/call with the real event step:
// sends, duplicates, holds, relays, unknown outcomes, talk lines, and the same flow as ottis_tools (skipped until that user exists).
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
import { TOOLS_TALK_AUTHOR } from '../../tools/events/model.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { sendHandlers } from '../../tools/handlers/send.ts';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { markInboxRead } from '../../tools/handlers/facts.ts';
import { apikeyDoc, HASH_KEY, HOSTS, RAW, send } from '../tools/helpers.js';
import { waMsg } from '../tools/events-helpers.js';
import { sendPolicyDocs, WA } from '../tools/send-helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);

/** The most recent 10:00 local time (15:00 UTC): no send is held by quiet hours, whatever hour the tests run. */
function daytime() {
  const now = new Date();
  const at = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 15);
  return new Date(at <= now.getTime() ? at : at - 24 * 60 * 60 * 1000);
}

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

describe('send_message and relay on ottis_test (B8)', { skip: SKIP }, () => {
  let admin;
  let adb;
  let clock;
  let carlosId;
  let tools = null;
  let toolsSkip = null;
  let app;
  const secs = (d) => Math.floor(d.getTime() / 1000);
  const actions = () => adb.collection('ottistools_actions');

  /** The service on a database function, with the real event step and the send handlers on a fake WhatsApp. */
  async function makeApp(dbFn) {
    const raise = alertRaiser(dbFn, () => clock);
    const audit = auditWriter(dbFn);
    const policy = createPolicyHolder({ db: dbFn, raise, now: () => clock });
    await policy.start();
    assert.equal(policy.state().ok, true, 'the send fixture policy loads');
    const wa = createFakeWhatsApp({ now: () => clock.getTime() });
    for (const c of policy.state().snapshot.directory.chats) for (const w of c.waIds) wa.addChat(w, c.name);
    const openwa = createFakeOpenWa(wa);
    const evs = createEvents({ db: dbFn, policy, raise, audit, hashKey: () => HASH_KEY, now: () => clock, mode: 'fake', openwa });
    const gate = createTokenGate({ db: dbFn, audit, raise, now: () => clock.getTime() });
    const handlers = sendHandlers({ db: dbFn, openwa, mode: 'fake', raise, now: () => clock });
    const toolsApp = createToolsApp({ hosts: HOSTS, db: dbFn, policy, gate, audit, raise, hashKey: () => HASH_KEY, openwa, events: evs.hooks, handlers, routes: evs.routes, now: () => clock });
    const server = createServer(toolsApp.handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const post = (path, body) => send(port, { method: 'POST', path: `/tools/v1/${path}`, token: RAW.loop, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    const sweep = createSendSweep({ db: dbFn, openwa, raise, directory: () => policy.state().snapshot.directory, now: () => clock });
    return {
      wa,
      intake: evs.intake,
      sweep,
      take: () => post('events/take'),
      call: (eventId, toolUseId, name, input) => post('call', { event_id: eventId, tool_use_id: toolUseId, name, input }),
      // Everything this app started stops here (the policy holder has no timer: tests poll it by hand).
      close: async () => {
        await sweep.stop();
        await evs.intake.stop();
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
    const docs = sendPolicyDocs();
    await adb.collection('rules').deleteMany({});
    for (const [coll, list] of Object.entries(docs)) if (list.length) await adb.collection(coll).insertMany(list);
    carlosId = new ObjectId();
    const ownerId = new ObjectId();
    const user = (id, over) => ({ _id: id, email: `fake-${id.toHexString()}@example.test`, name: 'Fake user', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: new Date(), updatedAt: new Date(), ...over });
    await adb.collection('betterauth_user').insertMany([user(carlosId, { ottisCarlos: true }), user(ownerId)]);
    await adb.collection('betterauth_apikey').insertOne(apikeyDoc(RAW.loop, 'loop', { _id: ownerId }));
    clock = daytime();
    app = await makeApp(() => adb);
    const password = env.OTTIS_MONGO_TOOLS_PASSWORD;
    if (!password || password.length < 16) toolsSkip = 'OTTIS_MONGO_TOOLS_PASSWORD is not in .env (and mongo-init has not created ottis_tools)';
    else {
      const client = connect('ottis_tools', password);
      try {
        await client.connect();
        await client.db(TEST_DB).collection('ottistools_talk').findOne({});
        tools = client;
      } catch {
        await client.close();
        toolsSkip = 'ottis_tools cannot sign in, or has an older role: run mongo-init again';
      }
    }
  });

  after(async () => {
    await app?.close();
    if (adb) {
      assert.equal(adb.databaseName, 'ottis_test');
      await adb.dropDatabase();
    }
    await Promise.all([admin?.close(), tools?.close()]);
  });

  beforeEach(async () => {
    for (const c of ['events', 'ottistools_actions', 'ottistools_talk', 'ottistools_inbox', 'ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts', 'ottismanager_presence']) await adb.collection(c).deleteMany({});
    await adb.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } });
    clock = daytime();
    app.wa.sends.length = 0; // the app is shared: each test counts only its own sends
  });

  /** A fake message from the partner in the fake group: in the fake WhatsApp, injected, taken in and taken. */
  async function taken(a = app, body = 'Ottis, can you check the fake invoice?') {
    const key = a.wa.receive(WA.group, { from: WA.partner, body, timestamp: secs(clock) - 5 });
    const [r] = await injectMessages(adb, [{ msg: waMsg({ key, body, ts: secs(clock) - 5 }) }], { now: clock });
    assert.equal(r.woken, true, JSON.stringify(r));
    assert.equal(await a.intake.processOne(r.eventId), 'queued');
    const t = await a.take();
    assert.equal(t.json.event_id, r.eventId);
    return { id: r.eventId, key };
  }

  test('a reply goes out once; the action has what intake reads; the audit has ids, never the text', async () => {
    const ev = await taken();
    const r = await app.call(ev.id, 'toolu_b8one', 'send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice.', reply_to_id: ev.key });
    assert.equal(r.json.content.status, 'sent', JSON.stringify(r.json));
    const [sent] = app.wa.sends;
    assert.deepEqual([app.wa.sends.length, sent.chat, sent.quotedKey], [1, WA.group, ev.key]);
    const a = await actions().findOne({ eventId: ev.id, toolUseId: 'toolu_b8one' });
    assert.deepEqual([a.status, a.chatId, a.sentKeys, a.channel, a.claim.state], ['sent', 'chat:fake-group', [sent.key], 'whatsapp', 'settled']);
    assert.ok(a.sentAt instanceof Date && a.text === 'I will check the fake invoice.');
    const audit = await adb.collection('ottistools_audit').findOne({ type: 'tool.call', toolUseId: 'toolu_b8one' });
    assert.deepEqual([audit.verdict, audit.ruleId, audit.actor.id, audit.targetChatId, audit.messageIds], ['allow', 'rule:send.ottis-answers', 'session:ottis', 'chat:fake-group', [sent.key]]);
    assert.ok(!JSON.stringify(audit).includes('fake invoice'), 'no text in the audit');
  });

  test('two identical calls at once send once; a repeat replays; the same text again is a duplicate', async () => {
    const ev = await taken();
    app.wa.failNext({ mode: 'delay', ms: 300 });
    const input = { chat_id: 'chat:fake-group', text: 'Only once, really.' };
    const [r1, r2] = await Promise.all([app.call(ev.id, 'toolu_twin', 'send_message', input), app.call(ev.id, 'toolu_twin', 'send_message', input)]);
    const statuses = [r1, r2].map((r) => r.json.content.status ?? r.json.content.error).sort();
    assert.deepEqual(statuses, ['sent', 'unavailable']);
    assert.equal(app.wa.sends.length, 1, 'sent once');
    const winner = r1.json.content.status === 'sent' ? r1 : r2;
    assert.deepEqual((await app.call(ev.id, 'toolu_twin', 'send_message', input)).json, winner.json, 'a later repeat replays');
    const dup = await app.call(ev.id, 'toolu_other', 'send_message', input);
    assert.equal(dup.json.content.error, 'duplicate');
    assert.equal(app.wa.sends.length, 1);
    assert.equal((await actions().findOne({ toolUseId: 'toolu_other' })).status, 'refused');
  });

  test('a hold (the Stop switch off) is stored with heldUntil; a relay over a route becomes an inbox item', async () => {
    await adb.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: false } });
    const ev = await taken();
    const held = await app.call(ev.id, 'toolu_held', 'send_message', { chat_id: 'chat:fake-group', text: 'Later.' });
    assert.deepEqual(held.json.content, { status: 'held', until: null });
    const a = await actions().findOne({ toolUseId: 'toolu_held' });
    assert.deepEqual([a.status, a.heldUntil, a.proposed.text], ['held', null, 'Later.']);
    // The Stop switch holds relays to sessions too: on again for the relay.
    await adb.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } });
    await markInboxRead(adb, 'session:fake-builder', clock);
    const r = await app.call(ev.id, 'toolu_relay', 'relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' });
    assert.deepEqual(r.json.content, { status: 'sent' });
    const item = await adb.collection('ottistools_inbox').findOne({ sessionId: 'session:fake-builder' });
    assert.deepEqual([item.kind, item.text, item.from.kind, item.chat.name], ['relay', 'Ottis, can you check the fake invoice?', 'route', 'Fake Group']);
    assert.equal(app.wa.sends.length, 0, 'nothing went to WhatsApp');
  });

  test('an unknown outcome: the model is told; the sweep checks once, 30 s later, and marks it sent', async () => {
    const ev = await taken();
    app.wa.failNext({ mode: 'after' });
    const r = await app.call(ev.id, 'toolu_unknown', 'send_message', { chat_id: 'chat:fake-group', text: 'Did it go?' });
    assert.equal(r.json.content.status, 'unknown');
    const start = clock;
    clock = new Date(start.getTime() + 31_000);
    assert.equal(await app.sweep.runOnce(), 1);
    const a = await actions().findOne({ toolUseId: 'toolu_unknown' });
    assert.deepEqual([a.status, a.sentKeys, a.checkAt], ['sent', [app.wa.sends[0].key], null]);
    assert.equal(await app.sweep.runOnce(), 0);
    assert.equal(app.wa.sends.length, 1, 'never sent again');
  });

  test("panel: a tools' talk line the talk poll never reads as Carlos's", async () => {
    const line = await adb.collection('ottistools_talk').insertOne({ at: clock, userId: carlosId.toHexString(), text: 'Ottis, what is on my list?' });
    assert.equal(await app.intake.pollTalk(), 1);
    const { eventId } = await adb.collection('ottistools_talk').findOne({ _id: line.insertedId });
    assert.equal(await app.intake.processOne(eventId), 'queued');
    assert.equal((await app.take()).json.event_id, eventId);
    const r = await app.call(eventId, 'toolu_panel', 'send_message', { chat_id: 'panel', text: 'Two fake items.' });
    assert.deepEqual(r.json.content, { status: 'sent_to_panel' });
    const mine = await adb.collection('ottistools_talk').findOne({ userId: TOOLS_TALK_AUTHOR });
    assert.deepEqual([mine.text, mine.kind, mine.eventId], ['Two fake items.', 'reply', eventId]);
    assert.equal(await app.intake.pollTalk(), 0);
    const after = await adb.collection('ottistools_talk').findOne({ _id: mine._id });
    assert.deepEqual([after.skipped, after.eventId], [undefined, eventId], 'never read by the poll');
    assert.equal(await adb.collection('events').countDocuments({ kind: 'carlos-session' }), 1);
  });

  test('as ottis_tools: a reply, a talk line, an inbox item and the sweep all fit the least-privilege role', async (t) => {
    if (toolsSkip) return t.skip(toolsSkip);
    const tapp = await makeApp(() => tools.db(TEST_DB));
    try {
      const ev = await taken(tapp);
      const r = await tapp.call(ev.id, 'toolu_role1', 'send_message', { chat_id: 'chat:fake-group', text: 'Least privilege.' });
      assert.equal(r.json.content.status, 'sent', JSON.stringify(r.json));
      await markInboxRead(tools.db(TEST_DB), 'session:fake-builder', clock);
      const rel = await tapp.call(ev.id, 'toolu_role2', 'relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' });
      assert.deepEqual(rel.json.content, { status: 'sent' });
      tapp.wa.failNext({ mode: 'after' });
      const u = await tapp.call(ev.id, 'toolu_role3', 'send_message', { chat_id: 'chat:fake-group', text: 'Unknown, as the role.' });
      assert.equal(u.json.content.status, 'unknown');
      clock = new Date(clock.getTime() + 31_000);
      assert.equal(await tapp.sweep.runOnce(), 1);
      assert.equal((await actions().findOne({ toolUseId: 'toolu_role3' })).status, 'sent');
    } finally {
      await tapp.close();
    }
  });
});
