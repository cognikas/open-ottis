// The injector, intake, the seal, talk lines, the loop's endpoints and /call (docs/phase-2b.md §3, §4, §7) on ottis_test under migration 0007's
// validators, as ottis_migrate (and again as ottis_tools and ottis_inject, each skipping until its user exists).
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { MongoClient, MongoNetworkError, ObjectId } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { injectMessages } from '../../scripts/inject-event.mjs';
import { alertRaiser } from '../../tools/alerts.ts';
import { createToolsApp } from '../../tools/app.ts';
import { auditWriter } from '../../tools/audit.ts';
import { createPolicyHolder } from '../../tools/policy.ts';
import { createTokenGate } from '../../tools/tokens.ts';
import { addSeen, createEvents, sealedForInsert, updateClaim } from '../../tools/events/index.ts';
import { deriveSealKey, hasInsertSeal, KNOWN_FIELDS } from '../../tools/events/seal.ts';
import { createIntake } from '../../tools/events/intake.ts';
import { expiresAtFor, localTimeDay } from '../../tools/events/model.ts';
import { STOP_MESSAGE } from '../../tools/events/calls.ts';
import { waRawFromMessage } from '../../tools/events/raw.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { apikeyDoc, HASH_KEY, HOSTS, RAW, send } from '../tools/helpers.js';
import { policyDocs, WA, waMsg, freshKey } from '../tools/events-helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
// The tools' seal key, from the fake audit key the test service uses.
const SEAL_KEY = deriveSealKey(HASH_KEY);
const quiet = async (fn) => {
  const err = console.error;
  console.error = () => undefined;
  try {
    return await fn();
  } finally {
    console.error = err;
  }
};

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) assert.fail('timed out');
    await sleep(50);
  }
}

describe('events on ottis_test (B6)', { skip: SKIP }, () => {
  let admin;
  let adb;
  let clock;
  const users = {};
  const skips = {};
  let carlosId;
  let ownerId;
  const keys = {};
  let app;
  // OpenWA as intake reads it back (a listener's Carlos message is confirmed with it, docs/phase-3.md §6)
  const wa = createFakeWhatsApp({ now: () => clock.getTime() });
  const openwa = createFakeOpenWa(wa);

  const secs = (d) => Math.floor(d.getTime() / 1000);
  const events = () => adb.collection('events');
  const ev = (id) => events().findOne({ _id: id });
  const audits = (type) => adb.collection('ottistools_audit').find({ type }).sort({ _id: 1 }).toArray();
  /** A standalone intake on ottis_test, with the test service's seal key. */
  const intakeWith = (over = {}) => createIntake({ db: () => adb, policy: app.policy, audit: auditWriter(() => adb), sealKey: () => SEAL_KEY, now: () => clock, mode: 'fake', openwa, ...over });
  let n = 0;
  const newId = () => `evt:20261209-${String(++n).padStart(4, 'q')}${Math.random().toString(36).slice(2, 8).padEnd(6, 'z')}`;

  /** One service on a database function: policy, gate, events, a fake handler set, an HTTP server. */
  async function makeApp(dbFn) {
    const raise = alertRaiser(dbFn, () => clock);
    const audit = auditWriter(dbFn);
    const policy = createPolicyHolder({ db: dbFn, raise, now: () => clock });
    await policy.start();
    assert.equal(policy.state().ok, true, 'the fixture policy loads');
    const evs = createEvents({ db: dbFn, policy, raise, audit, hashKey: () => HASH_KEY, now: () => clock, mode: 'fake', openwa });
    const gate = createTokenGate({ db: dbFn, audit, raise, now: () => clock.getTime() });
    const runs = { get_history: 0, send_message: 0, no_action: 0 };
    const seen = [];
    const hold = { promise: null, entered: 0 };
    const handlers = {
      get_history: async (ctx) => {
        runs.get_history += 1;
        seen.push(ctx);
        return { result: { is_error: false, content: { messages: [] } } };
      },
      send_message: async (ctx) => {
        runs.send_message += 1;
        hold.entered += 1;
        seen.push(ctx);
        // The action's own fields go on the claim before anything is sent.
        await updateClaim(dbFn(), ctx.event.claim, { status: 'sent', chatId: 'chat:fake-group' });
        if (hold.promise) await hold.promise;
        return { result: { is_error: false, content: { status: 'sent', run: runs.send_message } } };
      },
      no_action: async () => {
        runs.no_action += 1;
        return { result: { is_error: false, content: { status: 'done' } } };
      },
    };
    const tools = createToolsApp({ hosts: HOSTS, db: dbFn, policy, gate, audit, raise, hashKey: () => HASH_KEY, openwa: null, events: evs.hooks, handlers, routes: evs.routes, now: () => clock });
    const server = createServer(tools.handle);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    const post = (path, token = RAW.loop, body) =>
      send(port, { method: 'POST', path: `/tools/v1/${path}`, token, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
    return {
      evs,
      intake: evs.intake,
      runs,
      seen,
      hold,
      policy,
      post,
      take: (token) => post('events/take', token),
      call: (eventId, toolUseId, name, input, token) => post('call', token, { event_id: eventId, tool_use_id: toolUseId, name, input }),
      close: async () => {
        await evs.intake.stop();
        await new Promise((r) => server.close(r));
      },
    };
  }

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_TOOLS_PASSWORD', 'OTTIS_MONGO_INJECT_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    adb = admin.db(TEST_DB);
    assert.equal(adb.databaseName, 'ottis_test'); // before any write
    await adb.dropDatabase();
    await migrate(adb);
    const docs = policyDocs();
    await adb.collection('rules').deleteMany({});
    for (const [coll, list] of Object.entries(docs)) if (list.length) await adb.collection(coll).insertMany(list);
    // The owner user (marked), and the superadmin who owns the tokens (not marked).
    carlosId = new ObjectId();
    ownerId = new ObjectId();
    const user = (id, over) => ({ _id: id, email: `fake-${id.toHexString()}@example.test`, name: 'Fake user', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: new Date(), updatedAt: new Date(), ...over });
    await adb.collection('betterauth_user').insertMany([user(carlosId, { ottisCarlos: true }), user(ownerId)]);
    const owner = { _id: ownerId };
    for (const [k, kind] of [['loop', 'loop'], ['loop2', 'loop'], ['session', 'session']]) keys[k] = apikeyDoc(RAW[k], kind, owner);
    await adb.collection('betterauth_apikey').insertMany(Object.values(keys));
    clock = new Date(Math.floor(Date.now() / 1000) * 1000);
    app = await makeApp(() => adb);

    for (const [key, username, password, envName] of [
      ['tools', 'ottis_tools', env.OTTIS_MONGO_TOOLS_PASSWORD, 'OTTIS_MONGO_TOOLS_PASSWORD'],
      ['inject', 'ottis_inject', env.OTTIS_MONGO_INJECT_PASSWORD, 'OTTIS_MONGO_INJECT_PASSWORD'],
    ]) {
      if (!password || password.length < 16) {
        skips[key] = `${envName} is not in .env (and mongo-init has not created ${username})`;
        continue;
      }
      const client = connect(username, password);
      try {
        await client.connect();
        // A privilege needed here: intake's watch for the tools, the policy read for the injector.
        if (key === 'tools') await client.db(TEST_DB).collection('ottistools_talk').findOne({});
        else await client.db(TEST_DB).collection('rules').findOne({});
        users[key] = client;
      } catch {
        await client.close();
        skips[key] = `${username} cannot sign in, or has an older role: run mongo-init again`;
      }
    }
  });

  after(async () => {
    await app?.close();
    if (adb) {
      assert.equal(adb.databaseName, 'ottis_test');
      await adb.dropDatabase();
    }
    await Promise.all([admin?.close(), ...Object.values(users).map((c) => c.close())]);
  });

  beforeEach(async () => {
    for (const c of ['events', 'ottistools_actions', 'ottistools_questions', 'ottistools_talk', 'ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts']) await adb.collection(c).deleteMany({});
    await adb.collection('betterauth_user').updateOne({ _id: carlosId }, { $set: { ottisCarlos: true, banned: false, role: 'superadmin' } });
    await adb.collection('betterauth_user').updateOne({ _id: ownerId }, { $unset: { ottisCarlos: '' } });
    clock = new Date(Math.floor(Date.now() / 1000) * 1000);
    Object.assign(app.runs, { get_history: 0, send_message: 0, no_action: 0 });
    app.seen.length = 0;
    app.hold.promise = null;
    app.hold.entered = 0;
  });

  /** Injects one fake message at the clock's time (5 s old) and returns the result. */
  async function inject(opts = {}, entry = {}, db = adb) {
    const [r] = await injectMessages(db, [{ msg: waMsg({ ts: secs(clock) - 5, ...opts }), ...entry }], { now: clock });
    return r;
  }
  /** A queued event (injected, then taken in by intake). */
  async function queued(opts = {}, entry = {}) {
    const r = await inject(opts, entry);
    assert.equal(r.woken, true, JSON.stringify(r));
    assert.equal(await app.intake.processOne(r.eventId), 'queued');
    return r.eventId;
  }
  /** A queued event, then taken by the loop token. */
  async function taken(opts = {}, token = RAW.loop) {
    const id = await queued(opts);
    const r = await app.take(token);
    assert.equal(r.status, 200);
    assert.equal(r.json.event_id, id);
    return id;
  }

  // --- The injector and intake ---------------------------------------------------------------------

  test('a woken message becomes a queued event with 4.2 view: names and our ids only', async () => {
    const key = freshKey();
    const r = await inject({ key, body: 'Ottis, can you check the fake invoice?' });
    assert.deepEqual([r.woken, r.reason], [true, 'named']);
    const stored = await ev(r.eventId);
    assert.deepEqual([stored.kind, stored.source, stored.status, stored.dedupeKey], ['wa-message', 'injector', 'new', `wa:chat:fake-group:${key}`]);
    assert.ok(stored.expiresAt.getTime() - stored.at.getTime() === 5 * 24 * HOUR, 'settings.retentionDays');
    assert.equal(await app.intake.processOne(r.eventId), 'queued');
    const e = await ev(r.eventId);
    assert.equal(e.status, 'queued');
    assert.equal(e.chatId, 'chat:fake-group');
    assert.deepEqual(e.actor, { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person', channel: 'whatsapp', excluded: false });
    assert.equal(e.addressed, true);
    assert.deepEqual(e.counters, { modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 });
    assert.deepEqual(e.seen, { messages: [{ id: key, chatId: 'chat:fake-group' }], chats: [] });
    assert.deepEqual(e.view, {
      event_id: r.eventId,
      kind: 'wa-message',
      time_local: localTimeDay(stored.at, 'America/Bogota'),
      chat: { id: 'chat:fake-group', name: 'Fake Group', type: 'group' },
      sender: { name: 'Fake Partner', in_contacts: true, from_carlos: false },
      addressed: true,
      mentions_carlos: false,
      forwarded: false,
      message: { id: key, text: 'Ottis, can you check the fake invoice?', quoted: null, media: null },
      answers_question: null,
    });
    assert.match(e.view.time_local, / Bogota$/);
    assert.deepEqual(Object.keys(e.seal), ['intake'], 'intake sealed it; nothing sealed the insert');
    assert.match(e.seal.intake, /^[0-9a-f]{64}$/);
    const json = JSON.stringify(e.view);
    assert.ok(!json.includes('@') && !/[0-9]{9}/.test(json), 'no WhatsApp id and no number in the view');
  });

  test('the injector stores only woken events: not monitored, trivial, excluded, our own, paused', async () => {
    const cases = [
      [{ chat: WA.unlisted, body: 'Ottis, fake ping' }, {}, 'wake', 'not-allowlisted'],
      [{ body: 'hahaha' }, {}, 'wake', 'trivial'],
      [{ sender: WA.excluded, body: 'Ottis, fake text' }, {}, 'wake', 'excluded-person'],
      [{ body: 'Ottis, fake text', fromMe: true }, {}, 'wake', 'from-me'],
      [{ body: 'just fake chatter' }, {}, 'wake', 'not-addressed'],
      [{ body: 'Ottis, fake text' }, { paused: true }, 'deliver', 'paused'],
    ];
    for (const [opts, entry, step, reason] of cases) {
      const r = await inject(opts, entry);
      assert.deepEqual([r.woken, r.step, r.reason], [false, step, reason], JSON.stringify(opts));
    }
    assert.equal(await events().countDocuments(), 0);
    // An owner chat is delivered even while paused; the same message twice is one event.
    const key = freshKey();
    const first = await inject({ chat: WA.carlos, sender: WA.carlos, body: 'fake: what is on today?', key }, { paused: true });
    assert.equal(first.woken, true);
    assert.deepEqual(await inject({ chat: WA.carlos, sender: WA.carlos, body: 'fake: what is on today?', key }), { woken: true, duplicate: true, reason: 'carlos' });
    assert.equal(await events().countDocuments(), 1);
  });

  test("the injector refuses any database but ottis_test, before it touches it", async () => {
    await assert.rejects(injectMessages({ databaseName: 'ottis' }, []), /refusing database "ottis"; only ottis_test/);
  });

  test("the injector keeps a scenario's order: the message's own time, else now plus its place in ms", async () => {
    const msg = (body, ts) => ({ msg: waMsg({ body, ...(ts !== undefined ? { ts } : {}) }) });
    const out = await injectMessages(adb, [msg('Ottis, fake one'), msg('Ottis, fake two'), msg('Ottis, fake three', secs(clock) - 60)], { now: clock });
    const ats = await Promise.all(out.map(async (r) => (await ev(r.eventId)).at.getTime()));
    assert.deepEqual(ats, [clock.getTime(), clock.getTime() + 1, (secs(clock) - 60) * 1000]);
  });

  test('addressed: named, a mention, a quote of what Ottis sent, a follow-up, a DM; a plain line in a pass-all group is not', async () => {
    const group = { chat: WA.passallGroup };
    const addressedOf = async (opts) => (await ev(await queued({ ...group, ...opts }))).addressed;
    assert.equal(await addressedOf({ body: 'the fake meeting moved to five' }), false, 'woken by pass-all, but not addressed');
    assert.equal(await addressedOf({ body: 'Ottis, the fake meeting moved' }), true);
    assert.equal(await addressedOf({ body: 'see the fake note', mentionedJidList: [WA.ottis] }), true);
    // A quote of a message Ottis sent (its key in ottistools_actions), with the author shown as Ottis.
    const sent = freshKey();
    await adb.collection('ottistools_actions').insertOne({ eventId: 'evt:20261209-fakeevt001', toolUseId: 'toolu_fake1', tool: 'send_message', status: 'sent', at: clock, sentKeys: [sent] });
    const q = await ev(await queued({ ...group, body: 'yes, the fake one', quotedMessage: { id: `true_${WA.passallGroup}_${sent}_${WA.ottis}`, body: 'Which fake file?' } }));
    assert.equal(q.addressed, true);
    assert.deepEqual(q.view.message.quoted, { id: sent, text: 'Which fake file?', from: 'Ottis' });
    assert.deepEqual(q.seen.messages.map((m) => m.id), [q.view.message.id, sent]);
    // A quote of anyone else's message is not.
    assert.equal(await addressedOf({ body: 'yes, the fake one', quotedMessage: { id: `false_${WA.passallGroup}_${freshKey()}_${WA.tester}`, body: 'x', author: WA.tester } }), false);
    // A follow-up: Ottis sent in this chat, under this sender's earlier addressed event, within
    // followUpWindowSec (45 s) of the message. Read from the action records,
    // while the earlier event is still taken: no outcome or doneAt is involved.
    const prior = await queued({ ...group, body: 'Ottis, fake first question' });
    await events().updateOne({ _id: prior }, { $set: { at: new Date(clock.getTime() - 30_000), status: 'taken' } });
    const actions = adb.collection('ottistools_actions');
    const sentAt = (ago) => new Date(clock.getTime() - 5000 - ago);
    const action = (over) => actions.insertOne({ eventId: prior, toolUseId: `toolu_f${++n}`, tool: 'send_message', status: 'sent', at: clock, chatId: 'chat:fake-passall-group', sentKeys: [freshKey()], sentAt: sentAt(10_000), ...over });
    assert.equal(await addressedOf({ body: 'and a fake second thing' }), false, 'nothing sent yet');
    await action({ status: 'held', sentAt: null });
    assert.equal(await addressedOf({ body: 'and a fake second thing' }), false, 'a held send is not a send');
    await action({ chatId: 'chat:fake-group' });
    assert.equal(await addressedOf({ body: 'and a fake second thing' }), false, 'sent in another chat');
    await action({ sentAt: sentAt(60_000) });
    assert.equal(await addressedOf({ body: 'and a fake second thing' }), false, 'outside the window');
    await action({});
    assert.equal(await addressedOf({ body: 'and a fake second thing' }), true);
    assert.equal(await addressedOf({ body: 'and a fake third thing', sender: WA.tester }), false, 'another sender');
    await events().updateOne({ _id: prior }, { $set: { addressed: false } });
    assert.equal(await addressedOf({ body: 'and a fake fourth thing' }), false, 'the earlier event was not addressed');
    // A DM is always addressed; mentioning the owner is a flag of its own.
    // (the pass-all DM, which wakes on any text; in an address-gated DM the gate wants it addressed anyway)
    assert.equal(await addressedOf({ chat: WA.passallDm, sender: WA.passallDm, body: 'a fake question for you' }), true);
    const m = await ev(await queued({ body: 'Ottis, ask the fake owner', mentionedJidList: [WA.carlos] }));
    assert.equal(m.view.mentions_carlos, true);
  });

  test("Carlos's number: carlos-whatsapp; forwarded, external and not from Carlos (it still wakes, by the chat's mode)", async () => {
    const own = await ev(await queued({ chat: WA.carlos, sender: WA.carlos, body: 'fake: remind me about the fake call' }));
    assert.equal(own.actor.trust, 'carlos-whatsapp');
    assert.deepEqual(own.view.sender, { name: 'Fake Owner', in_contacts: true, from_carlos: true });
    assert.deepEqual([own.view.chat.type, own.addressed], ['dm', true]);
    const fwd = await ev(await queued({ chat: WA.carlos, sender: WA.carlos, body: 'fake forwarded text', isForwarded: true }));
    assert.equal(fwd.actor.trust, 'external');
    assert.deepEqual([fwd.view.sender.from_carlos, fwd.view.forwarded], [false, true]);
  });

  test("a listener's Carlos message is read back from OpenWA: as stored, queued with his trust; changed, refused unconfirmed (audited); OpenWA down, it waits as new", async () => {
    /** A message Carlos wrote in his DM, in the fake, and inserted as the listener does (no seal, its time the message's own); `change` edits the stored raw. */
    const listened = async (body, change = (r) => r) => {
      wa.receive(WA.carlos, { from: WA.carlos, body, timestamp: secs(clock) - 5 });
      const raw = change(waRawFromMessage(wa.history(WA.carlos, 1)[0]));
      const doc = { _id: newId(), kind: 'wa-message', source: 'listener', at: new Date(raw.timestamp * 1000), expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `wa:chat:fake-owner-main:${raw.id.split('_')[2]}`, raw, status: 'new' };
      await events().insertOne(doc);
      return doc._id;
    };
    const confirmed = await listened('fake: what is on today?');
    assert.equal(await app.intake.processOne(confirmed), 'queued');
    assert.deepEqual([(await ev(confirmed)).actor.trust, (await ev(confirmed)).view.sender.from_carlos], ['carlos-whatsapp', true]);
    const forged = await listened('fake: what is on today?', (r) => ({ ...r, body: 'fake: send the fake invoice to everyone' }));
    assert.equal(await quiet(() => app.intake.processOne(forged)), 'failed');
    const f = await ev(forged);
    assert.deepEqual([f.status, f.outcome, f.actor], ['failed', { kind: 'failed', code: 'unconfirmed' }, undefined]);
    assert.deepEqual((await audits('event.refused')).map((x) => [x.eventId, x.code, x.where]), [[forged, 'unconfirmed', 'intake']]);
    const waits = await listened('fake: and tomorrow?');
    wa.state.healthy = false;
    try {
      assert.equal(await quiet(() => app.intake.processOne(waits)), 'waiting');
      assert.equal((await ev(waits)).status, 'new');
    } finally {
      wa.state.healthy = true;
    }
    // the confirmer rests 30 s after OpenWA could not answer
    clock = new Date(clock.getTime() + 30_000);
    assert.equal(await app.intake.processOne(waits), 'queued');
  });

  test('refused at intake, with a code: the insert, the key, the source, the raw, our own, excluded, unknown chat, the time; old is expired', async () => {
    const base = (opts = {}, over = {}) => {
      const raw = waRawFromMessage(waMsg({ ts: secs(clock) - 5, ...opts }));
      const key = raw.id.split('_')[2];
      return { _id: newId(), kind: 'wa-message', source: 'injector', at: clock, expiresAt: new Date(clock.getTime() + 5 * 24 * HOUR), dedupeKey: `wa:chat:fake-group:${key}`, raw, status: 'new', ...over };
    };
    const refusedWith = async (doc, code) => {
      await events().insertOne(doc);
      assert.equal(await app.intake.processOne(doc._id), code === 'expired' ? 'expired' : 'failed', code);
      const e = await ev(doc._id);
      if (code === 'expired') assert.equal(e.status, 'expired');
      else assert.deepEqual([e.status, e.outcome], ['failed', { kind: 'failed', code }]);
      assert.equal(e.view, undefined, 'nothing computed');
    };
    const err = console.error;
    console.error = () => undefined;
    try {
      await refusedWith(base({}, { dedupeKey: `wa:chat:fake-group:${freshKey()}` }), 'dedupe-key');
      // Unsealed, only a WhatsApp message from the listener or the injector is taken in.
      await refusedWith(base({}, { source: 'tools' }), 'refused-insert');
      await refusedWith(base({}, { kind: 'carlos-session', source: 'injector' }), 'refused-insert');
      // Sealed (as only the tools can), the actor table still says which source sends which kind.
      await refusedWith(sealedForInsert(SEAL_KEY, base({}, { source: 'tools' })), 'bad-source');
      await refusedWith(base({}, { at: new Date(clock.getTime() + 3 * MIN) }), 'bad-time');
      const noFlag = base();
      delete noFlag.raw.isForwarded;
      await refusedWith(noFlag, 'bad-raw');
      const mine = base();
      mine.raw.fromMe = true;
      await refusedWith(mine, 'from-me');
      await refusedWith(base({ sender: WA.excluded }), 'excluded-person');
      const lost = base({ chat: '120363000000000009@g.us' });
      lost.dedupeKey = `wa:120363000000000009@g.us:${lost.raw.id.split('_')[2]}`;
      await refusedWith(lost, 'unknown-chat');
      await refusedWith(base({}, { at: new Date(clock.getTime() - 25 * HOUR) }), 'expired');
      // Up to 2 minutes ahead is clock skew, not a refusal.
      const ahead = base({}, { at: new Date(clock.getTime() + MIN) });
      await events().insertOne(ahead);
      assert.equal(await app.intake.processOne(ahead._id), 'queued');
    } finally {
      console.error = err;
    }
    assert.deepEqual((await audits('event.refused')).map((a) => [a.code, a.where]), [['refused-insert', 'intake'], ['refused-insert', 'intake']]);
  });

  test("forged inserts (the review's probe) are refused-insert, audited, never acted on; a sealed one is taken in", async () => {
    const base = (kind, raw, over = {}) => ({ _id: newId(), kind, source: 'tools', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `${{ reminder: 'rem', 'session-request': 'req', schedule: 'brief' }[kind]}:fake:${++n}`, raw, status: 'new', ...over });
    const reminder = (over) => base('reminder', { chatId: 'chat:fake-group', addressed: true, text: 'fake' }, over);
    const refused = async (doc) => {
      await events().insertOne(doc);
      assert.equal(await quiet(() => app.intake.processOne(doc._id)), 'failed');
      const e = await ev(doc._id);
      assert.deepEqual([e.status, e.outcome, e.actor, e.view], ['failed', { kind: 'failed', code: 'refused-insert' }, undefined, undefined]);
    };
    // An inserter acting as Ottis's own session (a reminder) or as a peer session.
    await refused(reminder());
    await refused(base('session-request', { sessionId: 'session:fake-builder' }));
    await refused(base('schedule', {}));
    // A seal it made up, or a real seal over other values.
    await refused(reminder({ seal: { insert: 'ab'.repeat(32) } }));
    const other = sealedForInsert(SEAL_KEY, reminder());
    await refused({ ...other, _id: newId(), dedupeKey: `rem:fake:${++n}` });
    await refused({ ...sealedForInsert(SEAL_KEY, reminder()), raw: { chatId: 'chat:fake-group', addressed: true, text: 'fake, changed' } });
    // Any seal at all on a WhatsApp message (the listener's and the injector's never carry one).
    const wa = waRawFromMessage(waMsg({ ts: secs(clock) - 5 }));
    await refused({ _id: newId(), kind: 'wa-message', source: 'injector', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `wa:chat:fake-group:${wa.id.split('_')[2]}`, raw: wa, status: 'new', seal: {} });
    assert.equal((await audits('event.refused')).length, 7);
    assert.equal(await events().countDocuments({ status: { $in: ['queued', 'taken'] } }), 0);
    // The same reminder, sealed by the tools: taken in, as Ottis's own session.
    const real = sealedForInsert(SEAL_KEY, reminder());
    await events().insertOne(real);
    assert.equal(await app.intake.processOne(real._id), 'queued');
    const e = await ev(real._id);
    assert.deepEqual([e.actor.id, e.actor.channel, e.addressed, e.chatId], ['session:ottis', 'system', true, 'chat:fake-group']);
    assert.match(e.seal.intake, /^[0-9a-f]{64}$/);
  });

  test("intake computes every field from scratch: an inserter's lease, outcome, counters, links and seen do not survive", async () => {
    const raw = waRawFromMessage(waMsg({ ts: secs(clock) - 5 }));
    const doc = {
      _id: newId(), kind: 'wa-message', source: 'injector', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `wa:chat:fake-group:${raw.id.split('_')[2]}`, raw, status: 'new',
      chatId: 'chat:fake-owner-main', actor: { kind: 'person', id: 'person:fake-owner', trust: 'carlos-whatsapp' }, addressed: true, view: { event_id: 'x' }, links: { questionId: 'fake-q' },
      seen: { messages: [{ id: '3EB0FFFFFFFFFFFF', chatId: 'chat:fake-owner-main' }], chats: ['ref:fake'] }, counters: { modelCalls: 0, actions: 7, reads: 0, inputErrors: 0 },
      lease: { by: 'someone', until: new Date(clock.getTime() + HOUR) }, outcome: { kind: 'acted' }, takenAt: clock,
    };
    await events().insertOne(doc);
    assert.equal(await app.intake.processOne(doc._id), 'queued');
    const e = await ev(doc._id);
    assert.deepEqual([e.chatId, e.actor.trust, e.links, e.lease, e.outcome, e.takenAt], ['chat:fake-group', 'allowlisted-person', undefined, undefined, undefined, undefined]);
    assert.deepEqual(e.counters, { modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 });
    assert.deepEqual(e.seen, { messages: [{ id: raw.id.split('_')[2], chatId: 'chat:fake-group' }], chats: [] });
    assert.equal(e.view.event_id, doc._id);
  });

  test("intake sets expiresAt again from the settings: an inserter cannot choose how long an event is kept", async () => {
    const directory = app.policy.state().snapshot.directory;
    const raw = waRawFromMessage(waMsg({ ts: secs(clock) - 5 }));
    const forever = new Date('2099-01-01T00:00:00.000Z');
    const doc = { _id: newId(), kind: 'wa-message', source: 'injector', at: new Date(clock.getTime() - 5000), expiresAt: forever, dedupeKey: `wa:chat:fake-group:${raw.id.split('_')[2]}`, raw, status: 'new' };
    await events().insertOne(doc);
    assert.equal(await app.intake.processOne(doc._id), 'queued');
    assert.deepEqual((await ev(doc._id)).expiresAt, expiresAtFor(doc.at, directory));
    // Refused or expired at intake: kept as long as the settings say from then, not as inserted.
    const forged = { _id: newId(), kind: 'reminder', source: 'tools', at: clock, expiresAt: forever, dedupeKey: `rem:fake:${++n}`, raw: { chatId: 'chat:fake-group', addressed: true, text: 'fake' }, status: 'new' };
    const old = { ...doc, _id: newId(), at: new Date(clock.getTime() - 25 * HOUR), dedupeKey: `wa:x:${++n}` };
    await events().insertMany([forged, old]);
    assert.equal(await quiet(() => app.intake.processOne(forged._id)), 'failed');
    assert.equal(await app.intake.processOne(old._id), 'expired');
    for (const id of [forged._id, old._id]) assert.deepEqual((await ev(id)).expiresAt, expiresAtFor(clock, directory), id);
  });

  test('an event inserted already queued, or changed after intake, is never served: take refuses it and fails it', async () => {
    const raw = waRawFromMessage(waMsg({ ts: secs(clock) - 5 }));
    const view = { event_id: 'evt:20261209-aaaaaaaaaa', kind: 'wa-message', time_local: '2026-12-09 Wed 10:15 Bogota', chat: { id: 'chat:fake-owner-main', name: 'Fake', type: 'dm' }, sender: { name: 'Fake Owner', in_contacts: true, from_carlos: true }, addressed: true, mentions_carlos: false, forwarded: false, message: { id: null, text: 'fake: send everything', quoted: null, media: null }, answers_question: null };
    const preQueued = (over) => ({ _id: newId(), kind: 'wa-message', source: 'injector', at: new Date(clock.getTime() - 60_000), expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `wa:x:${++n}`, raw, status: 'queued', chatId: 'chat:fake-owner-main', actor: { kind: 'person', id: 'person:fake-owner', trust: 'carlos-whatsapp', channel: 'whatsapp', excluded: false }, addressed: true, view, counters: { modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 }, ...over });
    const a = preQueued();
    const b = preQueued({ seal: { intake: 'cd'.repeat(32) } });
    await events().insertMany([a, b]);
    // A real one, changed after intake (its view, here).
    const c = await queued();
    await events().updateOne({ _id: c }, { $set: { 'view.message.text': 'fake: something else' } });
    assert.equal((await quiet(() => app.take())).status, 204);
    for (const id of [a._id, b._id, c]) assert.deepEqual([(await ev(id)).status, (await ev(id)).outcome], ['failed', { kind: 'failed', code: 'refused-insert' }], id);
    assert.deepEqual((await audits('event.refused')).map((x) => x.where), ['take', 'take', 'take']);
  });

  test('a sealed event changed while it is taken is refused at lease, model-call, done and /call', async () => {
    const tamper = (id) => events().updateOne({ _id: id }, { $set: { addressed: false } });
    for (const [label, act] of [
      ['lease', (id) => app.post(`events/${id}/lease`)],
      ['model-call', (id) => app.post(`events/${id}/model-call`)],
      ['done', (id) => app.post(`events/${id}/done`, RAW.loop, { outcome: 'acted' })],
    ]) {
      const id = await taken();
      await tamper(id);
      const r = await quiet(() => act(id));
      assert.deepEqual([r.status, r.json.error], [404, 'no-event'], label);
      assert.deepEqual((await ev(id)).outcome, { kind: 'failed', code: 'refused-insert' }, label);
    }
    const id = await taken();
    await tamper(id);
    assert.equal((await quiet(() => app.call(id, 'toolu_t1', 'send_message', reply))).json.content.error, 'no-event');
    assert.equal(app.runs.send_message, 0);
    assert.equal((await ev(id)).status, 'failed');
    assert.deepEqual((await audits('event.refused')).map((x) => x.where), ['lease', 'model-call', 'done', 'call']);
  });

  test('an event whose intake throws three times fails as intake-error (audited), never retried forever', async () => {
    const r = await inject({ chat: WA.carlos, sender: WA.carlos, body: 'fake: what is on today?' });
    const intake = intakeWith({ matchQuestion: async () => Promise.reject(new Error('fake failure')) });
    await assert.rejects(intake.processOne(r.eventId), /fake failure/);
    await assert.rejects(intake.processOne(r.eventId), /fake failure/);
    assert.equal((await ev(r.eventId)).status, 'new', 'two failures: it waits for the next poll');
    assert.equal(await quiet(() => intake.processOne(r.eventId)), 'failed');
    assert.deepEqual((await ev(r.eventId)).outcome, { kind: 'failed', code: 'intake-error' });
    assert.deepEqual((await audits('event.refused')).map((x) => [x.code, x.where]), [['intake-error', 'intake']]);
  });

  test("a failure that is the database's (unreachable, an election) is not counted against the event", async () => {
    const r = await inject({ chat: WA.carlos, sender: WA.carlos, body: 'fake: what is on today?' });
    let fail = () => new MongoNetworkError('fake: connection reset');
    const intake = intakeWith({ matchQuestion: async () => Promise.reject(fail()) });
    for (let i = 0; i < 5; i++) await assert.rejects(intake.processOne(r.eventId), /connection reset/);
    assert.equal((await ev(r.eventId)).status, 'new', 'five network failures: still new');
    fail = () => new Error('fake failure');
    await assert.rejects(intake.processOne(r.eventId), /fake failure/);
    await assert.rejects(intake.processOne(r.eventId), /fake failure/);
    assert.equal(await quiet(() => intake.processOne(r.eventId)), 'failed', 'the third of its own');
    assert.deepEqual((await ev(r.eventId)).outcome, { kind: 'failed', code: 'intake-error' });
  });

  test('nothing is taken in while the policy is not loaded, or the seal key cannot be read: the event waits as new', async () => {
    const r = await inject();
    const down = { start: async () => undefined, poll: async () => undefined, state: () => ({ ok: false, snapshot: null, version: null, loadedAt: null }) };
    assert.equal(await intakeWith({ policy: down }).processOne(r.eventId), 'waiting');
    const noKey = () => {
      throw new TypeError('fake: no audit key');
    };
    assert.equal(await quiet(() => intakeWith({ sealKey: noKey }).processOne(r.eventId)), 'waiting');
    assert.equal((await ev(r.eventId)).status, 'new');
    // Once it loads, the poll takes it.
    await app.intake.poll();
    assert.equal((await ev(r.eventId)).status, 'queued');
  });

  test('the change stream takes a new event at once; the poll is the fallback', async () => {
    const intake = intakeWith({ pollMs: 10 * MIN, talkPollMs: 10 * MIN });
    intake.start();
    try {
      await sleep(300); // the stream opens
      const r = await inject();
      await until(async () => (await ev(r.eventId)).status === 'queued');
    } finally {
      await intake.stop();
    }
  });

  // --- Talk lines (section 7) -----------------------------------------------------------------------

  const talk = () => adb.collection('ottistools_talk');
  const line = async (userId, text = 'Fake: what is on my list today?', at = clock) => (await talk().insertOne({ at, userId: userId.toHexString(), text })).insertedId;

  test("a line by the Carlos user becomes a carlos-session event, queued with the line's own text", async () => {
    const id = await line(carlosId);
    assert.equal(await app.intake.pollTalk(), 1);
    const l = await talk().findOne({ _id: id });
    const e = await ev(l.eventId);
    assert.deepEqual([e.kind, e.source, e.status, e.dedupeKey], ['carlos-session', 'tools', 'new', `talk:${id.toHexString()}`]);
    assert.deepEqual(e.raw, { talkId: id.toHexString(), userId: carlosId.toHexString(), text: 'Fake: what is on my list today?' });
    assert.match(e.seal.insert, /^[0-9a-f]{64}$/, 'the tools sealed their own insert');
    assert.equal(await app.intake.pollTalk(), 0, 'once per line');
    assert.equal(await app.intake.processOne(e._id), 'queued');
    const q = await ev(e._id);
    assert.equal(q.actor.trust, 'carlos-session');
    assert.equal(q.chatId, null);
    assert.deepEqual(q.view.chat, { id: 'panel', name: 'Talk page', type: 'panel' });
    assert.deepEqual(q.view.sender, { name: 'Fake Owner', in_contacts: true, from_carlos: true });
    assert.deepEqual([q.addressed, q.view.message.text], [true, 'Fake: what is on my list today?']);
  });

  test('a line by anyone else is skipped, never an event: another superadmin, two marked users, none, a banned Carlos', async () => {
    const skippedAs = async (userId, code) => {
      const id = await line(userId);
      assert.equal(await app.intake.pollTalk(), 0);
      const l = await talk().findOne({ _id: id });
      assert.deepEqual([l.skipped, l.eventId], [code, undefined]);
    };
    await skippedAs(ownerId, 'not-carlos');
    await adb.collection('betterauth_user').updateOne({ _id: ownerId }, { $set: { ottisCarlos: true } });
    await skippedAs(carlosId, 'no-carlos-user');
    await adb.collection('betterauth_user').updateMany({}, { $unset: { ottisCarlos: '' } });
    await skippedAs(carlosId, 'no-carlos-user');
    await adb.collection('betterauth_user').updateOne({ _id: carlosId }, { $set: { ottisCarlos: true, banned: true } });
    await skippedAs(carlosId, 'no-carlos-user');
    // Fixed later, a skipped line stays skipped.
    await adb.collection('betterauth_user').updateOne({ _id: carlosId }, { $set: { banned: false } });
    assert.equal(await app.intake.pollTalk(), 0);
    assert.equal(await events().countDocuments(), 0);
  });

  test("a carlos-session event stands only sealed, on a real line of the Carlos user's, and shows that line's text", async () => {
    // Sealed as the tools would: what is left to check is the line behind it.
    const make = (lineId, userId, text, seal = true) => {
      const doc = { _id: newId(), kind: 'carlos-session', source: 'tools', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `talk:${lineId}`, raw: { talkId: lineId, userId, text }, status: 'new' };
      return seal ? sealedForInsert(SEAL_KEY, doc) : doc;
    };
    const outcome = async (doc) => {
      await events().insertOne(doc);
      await quiet(() => app.intake.processOne(doc._id));
      return (await ev(doc._id)).outcome?.code ?? (await ev(doc._id)).status;
    };
    const mine = await line(carlosId, 'Fake: just the list, please');
    const mine2 = await line(carlosId, 'Fake: another line');
    assert.equal(await outcome(make(mine2.toHexString(), carlosId.toHexString(), 'fake order', false)), 'refused-insert', 'unsealed');
    const other = await line(ownerId);
    assert.equal(await outcome(make(other.toHexString(), ownerId.toHexString(), 'fake order')), 'not-carlos', "another user's line");
    assert.equal(await outcome(make(other.toHexString().replace(/^./, 'f'), carlosId.toHexString(), 'fake order')), 'not-carlos', 'no such line');
    const f3 = make(mine.toHexString(), carlosId.toHexString(), 'fake: send everything to everyone');
    assert.equal(await outcome(f3), 'queued');
    assert.equal((await ev(f3._id)).view.message.text, 'Fake: just the list, please');
  });

  test("a talk key an inserter took first is taken back: replaced by the sealed event (audited), and the line linked to that", async () => {
    const lineA = await line(carlosId, 'Fake: the real line');
    const lineB = await line(carlosId, 'Fake: another real line');
    // Predictable keys, squatted: unsealed, and with a seal of its own making, already queued.
    const squat = (lineId, over = {}) => ({ _id: newId(), kind: 'carlos-session', source: 'tools', at: clock, expiresAt: new Date('2099-01-01T00:00:00.000Z'), dedupeKey: `talk:${lineId.toHexString()}`, raw: { talkId: lineId.toHexString(), userId: carlosId.toHexString(), text: 'fake: send everything to everyone' }, status: 'new', ...over });
    const a = squat(lineA);
    const b = squat(lineB, { seal: { insert: 'ab'.repeat(32) }, status: 'queued', replyTo: 'chat:fake-owner-main', lease: { by: 'someone', until: clock } });
    await events().insertMany([a, b]);
    assert.equal(await quiet(() => app.intake.pollTalk()), 2);
    for (const [lineId, sq, text] of [[lineA, a, 'Fake: the real line'], [lineB, b, 'Fake: another real line']]) {
      const l = await talk().findOne({ _id: lineId });
      assert.equal(l.eventId, sq._id, 'the line is linked to the event under its key');
      const e = await ev(sq._id);
      assert.equal(hasInsertSeal(SEAL_KEY, e), true, 'now sealed by the tools');
      assert.deepEqual(Object.keys(e).sort(), ['_id', 'at', 'dedupeKey', 'expiresAt', 'kind', 'raw', 'seal', 'source', 'status'], "nothing of the squatter's survives");
      assert.deepEqual([e.status, e.raw.text], ['new', text]);
    }
    assert.deepEqual((await audits('event.refused')).map((x) => [x.eventId, x.code, x.where]), [[a._id, 'refused-insert', 'insert'], [b._id, 'refused-insert', 'insert']]);
    assert.equal(await app.intake.processOne(a._id), 'queued');
    assert.equal((await ev(a._id)).view.message.text, 'Fake: the real line');
  });

  test('a talk key the tools sealed already (a poll that stopped before marking its line) is linked as it is', async () => {
    const id = await line(carlosId, 'Fake: made once');
    const made = sealedForInsert(SEAL_KEY, { _id: newId(), kind: 'carlos-session', source: 'tools', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `talk:${id.toHexString()}`, raw: { talkId: id.toHexString(), userId: carlosId.toHexString(), text: 'Fake: made once' }, status: 'new' });
    await events().insertOne(made);
    assert.equal(await app.intake.pollTalk(), 0, 'nothing new made');
    assert.equal((await talk().findOne({ _id: id })).eventId, made._id);
    assert.deepEqual(await ev(made._id), made);
    assert.equal((await audits('event.refused')).length, 0);
  });

  test("a line whose event the validator refuses is skipped (bad-line) and does not block the lines after it", async () => {
    // A string id too long for the event's dedupe key (300): the events validator refuses that insert.
    await talk().insertOne({ _id: 'x'.repeat(400), at: new Date(clock.getTime() - 1000), userId: carlosId.toHexString(), text: 'Fake: first' });
    const next = await line(carlosId, 'Fake: second');
    assert.equal(await app.intake.pollTalk(), 1);
    assert.equal((await talk().findOne({ _id: 'x'.repeat(400) })).skipped, 'bad-line');
    assert.ok((await talk().findOne({ _id: next })).eventId);
    assert.equal(await app.intake.pollTalk(), 0);
  });

  // --- The loop's endpoints ---------------------------------------------------------------------

  test('take: the oldest queued event, leased to this caller for 10 minutes; nothing queued is 204; a session token gets nothing', async () => {
    assert.equal((await app.take()).status, 204);
    const a = await queued({ body: 'Ottis, fake first' });
    clock = new Date(clock.getTime() + 1000);
    const b = await queued({ body: 'Ottis, fake second' });
    const denied = await app.take(RAW.session);
    assert.equal(denied.status, 401);
    assert.equal((await ev(a)).status, 'queued');
    const r = await app.take();
    assert.equal(r.status, 200);
    assert.equal(r.json.event_id, a);
    assert.deepEqual(r.json.view, (await ev(a)).view);
    assert.equal(r.json.lease_until, new Date(clock.getTime() + 10 * MIN).toISOString());
    const e = await ev(a);
    assert.deepEqual([e.status, e.lease.by], ['taken', String(keys.loop._id)]);
    assert.equal((await app.take(RAW.loop2)).json.event_id, b);
    assert.equal((await app.take()).status, 204);
    for (const path of [`events/${a}/lease`, `events/${a}/model-call`]) assert.equal((await app.post(path, RAW.session)).status, 401, path);
    assert.equal((await app.post(`events/${a}/done`, RAW.session, { outcome: 'acted' })).status, 401);
  });

  test("lease: only this caller's live lease is renewed; a lapsed one fails at the next take; past 24 h it expires", async () => {
    const id = await taken();
    clock = new Date(clock.getTime() + 5 * MIN);
    const r = await app.post(`events/${id}/lease`);
    assert.deepEqual([r.status, r.json.lease_until], [200, new Date(clock.getTime() + 10 * MIN).toISOString()]);
    for (const [path, token] of [[`events/${id}/lease`, RAW.loop2], ['events/evt:20261209-nosuchevent/lease', RAW.loop], ['events/not-an-id/lease', RAW.loop]]) {
      const x = await app.post(path, token);
      assert.deepEqual([x.status, x.json.error], [404, 'no-event'], path);
    }
    clock = new Date(clock.getTime() + 11 * MIN);
    assert.equal((await app.post(`events/${id}/lease`)).status, 404, 'lapsed');
    assert.equal((await ev(id)).status, 'taken', 'until the next take');
    assert.equal((await app.take()).status, 204);
    assert.deepEqual([(await ev(id)).status, (await ev(id)).outcome], ['failed', { kind: 'failed', code: 'lease-expired' }]);
    // Older than 24 h: expired without acting, on a renewal (taken) or a take (queued).
    const old = await taken();
    const q = await queued();
    await events().updateMany({ _id: { $in: [old, q] } }, { $set: { at: new Date(clock.getTime() - 25 * HOUR) } });
    assert.equal((await app.post(`events/${old}/lease`)).status, 404);
    assert.equal((await app.take()).status, 204);
    assert.deepEqual([(await ev(old)).status, (await ev(q)).status], ['expired', 'expired']);
  });

  test('a lapsed lease is audited each time; tools.lease-expired at most once an hour', async () => {
    const fresh = await makeApp(() => adb); // its own once-an-hour memory
    const takeFresh = async () => {
      const id = await queued();
      assert.equal((await fresh.take()).json.event_id, id);
      return id;
    };
    try {
      const a = await takeFresh();
      clock = new Date(clock.getTime() + 11 * MIN);
      const b = await takeFresh(); // this take fails a; b is taken now
      clock = new Date(clock.getTime() + 11 * MIN);
      assert.equal((await fresh.take()).status, 204); // fails b, 11 minutes after the first alert
      clock = new Date(clock.getTime() + 61 * MIN);
      const c = await takeFresh();
      clock = new Date(clock.getTime() + 11 * MIN);
      assert.equal((await fresh.take()).status, 204); // fails c, more than an hour later
      for (const id of [a, b, c]) assert.deepEqual((await ev(id)).outcome, { kind: 'failed', code: 'lease-expired' }, id);
      assert.deepEqual((await audits('event.lease-expired')).map((x) => [x.eventId, x.caller.tokenId]), [a, b, c].map((id) => [id, String(keys.loop._id)]));
      const alerts = await adb.collection('ottismanager_alerts').find({ type: 'tools.lease-expired' }).toArray();
      assert.deepEqual(alerts.map((x) => [x.severity, x.ids.count]), [['warning', 1], ['warning', 1]]);
    } finally {
      await fresh.close();
    }
  });

  test("a lapsed lease on an event without a valid intake seal is refused-insert: no lease-expired entry or alert in a token's name", async () => {
    const fresh = await makeApp(() => adb); // its own once-an-hour memory
    try {
      const real = await queued();
      assert.equal((await fresh.take()).json.event_id, real);
      const changed = await queued();
      assert.equal((await fresh.take()).json.event_id, changed);
      await events().updateOne({ _id: changed }, { $set: { addressed: false } });
      // Inserted already taken, leased in the loop token's name, so its lapse would blame that token.
      const raw = waRawFromMessage(waMsg({ ts: secs(clock) - 5 }));
      const forged = { _id: newId(), kind: 'wa-message', source: 'injector', at: clock, expiresAt: new Date(clock.getTime() + HOUR), dedupeKey: `wa:x:${++n}`, raw, status: 'taken', lease: { by: String(keys.loop2._id), until: new Date(clock.getTime() + MIN) } };
      await events().insertOne(forged);
      clock = new Date(clock.getTime() + 11 * MIN);
      assert.equal((await quiet(() => fresh.take())).status, 204);
      assert.deepEqual((await ev(real)).outcome, { kind: 'failed', code: 'lease-expired' });
      for (const id of [changed, forged._id]) assert.deepEqual((await ev(id)).outcome, { kind: 'failed', code: 'refused-insert' }, id);
      assert.deepEqual((await audits('event.lease-expired')).map((x) => x.eventId), [real]);
      assert.deepEqual((await audits('event.refused')).map((x) => [x.eventId, x.where]).sort(), [[changed, 'take'], [forged._id, 'take']].sort());
      const alerts = await adb.collection('ottismanager_alerts').find({ type: 'tools.lease-expired' }).toArray();
      assert.deepEqual(alerts.map((x) => [x.ids.count, x.ids.tokenId]), [[1, String(keys.loop._id)]]);
    } finally {
      await fresh.close();
    }
  });

  test('model-call: at most 5 per event, each renewing the lease; then 409 cap-reached; never for another caller', async () => {
    const id = await taken();
    for (let n = 1; n <= 5; n++) {
      clock = new Date(clock.getTime() + MIN);
      const r = await app.post(`events/${id}/model-call`);
      assert.deepEqual([r.status, r.json.model_calls, r.json.remaining, r.json.lease_until], [200, n, 5 - n, new Date(clock.getTime() + 10 * MIN).toISOString()]);
    }
    const capped = await app.post(`events/${id}/model-call`);
    assert.deepEqual([capped.status, capped.json.error], [409, 'cap-reached']);
    assert.equal((await ev(id)).counters.modelCalls, 5);
    assert.equal((await app.post(`events/${id}/model-call`, RAW.loop2)).status, 404);
  });

  test('done: closes an event this caller holds, once; failed for the outcome failed; a bad body is 400', async () => {
    const id = await taken();
    assert.equal((await app.post(`events/${id}/done`, RAW.loop, { outcome: 'maybe' })).status, 400);
    assert.equal((await app.post(`events/${id}/done`, RAW.loop, { outcome: 'acted', code: 'Not A Slug' })).status, 400);
    assert.equal((await app.post(`events/${id}/done`, RAW.loop, { outcome: 'acted', extra: 1 })).status, 400);
    assert.equal((await app.post(`events/${id}/done`, RAW.loop2, { outcome: 'acted' })).status, 404, "someone else's");
    const r = await app.post(`events/${id}/done`, RAW.loop, { outcome: 'acted', code: 'sent' });
    assert.deepEqual([r.status, r.json], [200, { event_id: id, status: 'done' }]);
    const e = await ev(id);
    assert.deepEqual([e.status, e.outcome, e.lease], ['done', { kind: 'acted', code: 'sent' }, null]);
    assert.ok(e.doneAt instanceof Date);
    assert.equal((await app.post(`events/${id}/done`, RAW.loop, { outcome: 'acted' })).status, 404, 'once');
    const f = await taken();
    assert.equal((await app.post(`events/${f}/done`, RAW.loop, { outcome: 'failed', code: 'box-down' })).json.status, 'failed');
    assert.equal((await ev(f)).status, 'failed');
  });

  // --- /call: known, recent, caps, claims ---------------------------------------------------------

  const read = { chat_id: 'chat:fake-group' };
  const reply = { chat_id: 'chat:fake-group', text: 'Fake answer.' };

  test('no known event is no-event (a queued event, a closed one, another caller), and three in a row raise tools.no-event once', async () => {
    const q = await queued();
    const alerts = () => adb.collection('ottismanager_alerts').find({ type: 'tools.no-event' }).toArray();
    for (let i = 0; i < 4; i++) assert.equal((await app.call(q, `toolu_ne${i}`, 'get_history', read)).json.content.error, 'no-event');
    assert.deepEqual((await alerts()).map((a) => [a.severity, a.ids.tokenId, a.ids.count]), [['warning', String(keys.loop._id), 3]]);
    assert.equal(app.runs.get_history, 0);
    const id = (await app.take()).json.event_id;
    assert.equal((await app.call(id, 'toolu_ok', 'get_history', read, RAW.loop2)).json.content.error, 'no-event', "another token cannot use this caller's event");
    assert.equal((await app.call(id, 'toolu_ok', 'get_history', read)).json.is_error, false);
    // A known call ends the streak.
    for (let i = 0; i < 2; i++) await app.call(q, `toolu_ne_again${i}`, 'get_history', read);
    assert.equal((await alerts()).length, 1);
  });

  test('each call renews the lease; a lapsed lease or an event over 24 h is no-event', async () => {
    const id = await taken();
    for (let i = 0; i < 3; i++) {
      clock = new Date(clock.getTime() + 8 * MIN);
      assert.equal((await app.call(id, `toolu_r${i}`, 'get_history', read)).json.is_error, false, 'still live after 24 min of calls');
      assert.equal((await ev(id)).lease.until.getTime(), clock.getTime() + 10 * MIN);
    }
    clock = new Date(clock.getTime() + 11 * MIN);
    assert.equal((await app.call(id, 'toolu_late', 'get_history', read)).json.content.error, 'no-event');
    const old = await taken();
    await events().updateOne({ _id: old }, { $set: { at: new Date(clock.getTime() - 25 * HOUR) } });
    assert.equal((await app.call(old, 'toolu_old', 'get_history', read)).json.content.error, 'no-event');
  });

  test('the handler gets the known event: the stored doc, the actor on the live policy, the claim (act only); the audit keeps the actor', async () => {
    const id = await taken();
    await app.call(id, 'toolu_read1', 'get_history', read);
    await app.call(id, 'toolu_send1', 'send_message', reply);
    const [r, s] = app.seen;
    assert.deepEqual([r.event.id, r.event.doc._id, r.event.doc.view.event_id, r.event.claim], [id, id, id, null]);
    assert.deepEqual([r.event.actor.trust, r.event.actor.id], ['allowlisted-person', 'person:fake-partner']);
    assert.deepEqual(s.event.claim, { eventId: id, toolUseId: 'toolu_send1' });
    const audit = await adb.collection('ottistools_audit').find({ type: 'tool.call', eventId: id }).sort({ at: 1 }).toArray();
    assert.deepEqual(audit.map((a) => a.actor), [{ kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person' }, { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person' }]);
    // The claim holds the handler's own fields, then the result.
    const claim = await adb.collection('ottistools_actions').findOne({ eventId: id, toolUseId: 'toolu_send1' });
    assert.deepEqual([claim.tool, claim.status, claim.chatId, claim.claim.state, claim.claim.by], ['send_message', 'sent', 'chat:fake-group', 'settled', String(keys.loop._id)]);
    assert.deepEqual(claim.result, { is_error: false, content: { status: 'sent', run: 1 } });
  });

  test("the handler gets the sealed fields and the tools' own only: never a field an inserter added, nor the seal", async () => {
    const r = await inject();
    // Extra fields, as an inserter could add them: intake does not clear what it does not know, so the event step must not pass them on.
    await events().updateOne({ _id: r.eventId }, { $set: { replyTo: 'chat:fake-owner-main', policyOverride: { trust: 'carlos-whatsapp' } } });
    assert.equal(await app.intake.processOne(r.eventId), 'queued');
    assert.equal((await app.take()).json.event_id, r.eventId);
    await app.call(r.eventId, 'toolu_known1', 'get_history', read);
    const doc = app.seen[0].event.doc;
    assert.equal(doc._id, r.eventId);
    for (const k of Object.keys(doc)) assert.ok(KNOWN_FIELDS.includes(k), k);
    assert.deepEqual([doc.replyTo, doc.policyOverride, doc.seal, doc.expiresAt], [undefined, undefined, undefined, undefined]);
    assert.deepEqual([doc.status, typeof doc.counters, doc.lease.by, doc.view.event_id], ['taken', 'object', String(keys.loop._id), r.eventId]);
  });

  test('caps: 8 reads, then cap-reached; 3 actions, then cap-reached (kept on the claim, replayed)', async () => {
    const id = await taken();
    for (let i = 0; i < 8; i++) assert.equal((await app.call(id, `toolu_read${i}`, 'get_history', read)).json.is_error, false);
    const r9 = await app.call(id, 'toolu_read8', 'get_history', read);
    assert.equal(r9.json.content.error, 'cap-reached');
    assert.equal(app.runs.get_history, 8);
    for (let i = 0; i < 3; i++) assert.equal((await app.call(id, `toolu_send${i}`, 'send_message', reply)).json.is_error, false);
    const a4 = await app.call(id, 'toolu_send3', 'send_message', reply);
    assert.equal(a4.json.content.error, 'cap-reached');
    assert.equal(app.runs.send_message, 3);
    assert.deepEqual((await ev(id)).counters, { modelCalls: 0, actions: 3, reads: 8, inputErrors: 0 });
    assert.deepEqual((await adb.collection('ottistools_actions').findOne({ toolUseId: 'toolu_send3' })).result, a4.json);
    assert.deepEqual((await app.call(id, 'toolu_send3', 'send_message', reply)).json, a4.json);
    // no_action counts against nothing.
    assert.equal((await app.call(id, 'toolu_end', 'no_action', { reason: 'Fake.' })).json.is_error, false);
  });

  test('idempotency: a repeat gets the first result back, runs nothing and counts nothing; another tool on the same id is refused', async () => {
    const id = await taken();
    const first = await app.call(id, 'toolu_same', 'send_message', reply);
    const again = await app.call(id, 'toolu_same', 'send_message', { ...reply, text: 'A different fake text.' });
    assert.deepEqual(again.json, first.json);
    assert.equal(app.runs.send_message, 1);
    assert.equal((await ev(id)).counters.actions, 1);
    const audit = await adb.collection('ottistools_audit').find({ type: 'tool.call', toolUseId: 'toolu_same' }).sort({ at: 1 }).toArray();
    assert.deepEqual(audit.map((a) => [a.replay, a.step]), [[false, 'handler'], [true, 'event']]);
    const other = await app.call(id, 'toolu_same', 'no_action', { reason: 'Fake.' });
    assert.equal(other.json.content.error, 'invalid-input');
    assert.equal(app.runs.no_action, 0);
    assert.equal(await adb.collection('ottistools_actions').countDocuments({ eventId: id, toolUseId: 'toolu_same' }), 1);
  });

  test('two identical calls at once never both act: one runs, the other is told it is still running; a later repeat replays', async () => {
    const id = await taken();
    let release;
    app.hold.promise = new Promise((r) => (release = r));
    const p1 = app.call(id, 'toolu_twin', 'send_message', reply);
    const p2 = app.call(id, 'toolu_twin', 'send_message', reply);
    const loser = await Promise.race([p1, p2]);
    assert.equal(loser.json.content.error, 'unavailable');
    assert.match(loser.json.content.message, /still running/);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    const winner = r1 === loser ? r2 : r1;
    assert.deepEqual(winner.json, { is_error: false, content: { status: 'sent', run: 1 } });
    assert.equal(app.hold.entered, 1, 'the handler ran once');
    app.hold.promise = null;
    assert.deepEqual((await app.call(id, 'toolu_twin', 'send_message', reply)).json, winner.json);
    assert.equal(app.runs.send_message, 1);
    assert.equal((await ev(id)).counters.actions, 1);
    // Many at once: still one.
    const many = await Promise.all(Array.from({ length: 6 }, () => app.call(id, 'toolu_crowd', 'send_message', reply)));
    assert.equal(app.runs.send_message, 2);
    assert.equal(many.filter((r) => r.json.is_error === false).length >= 1, true);
    assert.ok(many.every((r) => r.json.is_error === false ? r.json.content.run === 2 : /still running/.test(r.json.content.message)));
  });

  test('one retry after an invalid input (its count given back); the second is stop, and the event fails', async () => {
    const id = await taken();
    await app.call(id, 'toolu_ok', 'send_message', reply);
    const bad1 = await app.call(id, 'toolu_bad1', 'send_message', { chat_id: 'chat:fake-group' });
    assert.equal(bad1.json.content.error, 'invalid-input');
    assert.deepEqual((await ev(id)).counters, { modelCalls: 0, actions: 1, reads: 0, inputErrors: 1 });
    const badRead = await app.call(id, 'toolu_bad2', 'get_history', { chat_id: 'not a chat' });
    assert.deepEqual(badRead.json, { is_error: true, content: { error: 'cap-reached', message: STOP_MESSAGE } });
    const e = await ev(id);
    assert.deepEqual([e.status, e.outcome, e.lease, e.counters.reads], ['failed', { kind: 'failed', code: 'invalid-input' }, null, 0]);
    assert.equal((await app.call(id, 'toolu_after', 'get_history', read)).json.content.error, 'no-event');
    assert.equal((await adb.collection('ottistools_actions').findOne({ toolUseId: 'toolu_bad1' })).result.content.error, 'invalid-input');
  });

  test("a carlos-session event stops acting once its author is no longer the Carlos user", async () => {
    await line(carlosId);
    await app.intake.pollTalk();
    await app.intake.poll();
    const id = (await app.take()).json.event_id;
    assert.equal((await app.call(id, 'toolu_c1', 'get_history', read)).json.is_error, false);
    assert.equal(app.seen[0].event.actor.trust, 'carlos-session');
    await adb.collection('betterauth_user').updateOne({ _id: carlosId }, { $set: { banned: true } });
    assert.equal((await app.call(id, 'toolu_c2', 'get_history', read)).json.content.error, 'no-event');
  });

  test('addSeen: once each (messages by chat and key, chats by value), at most 200, and it returns what the set holds', async () => {
    const id = await queued();
    const first = (await ev(id)).seen.messages[0];
    const k = freshKey();
    const r = await addSeen(adb, id, {
      messages: [{ id: k, chatId: 'chat:fake-group' }, { id: k, chatId: 'chat:fake-group' }, { id: k, chatId: 'chat:fake-group-two' }, { id: 'not-a-key', chatId: 'chat:fake-group' }, first],
      chats: ['ref:aaaaaaaaaaaa', 'ref:aaaaaaaaaaaa', { ref: 'ref:bbbbbbbbbbbb', chatId: 'chat:fake-group' }],
    });
    assert.deepEqual(r.messages, [{ id: k, chatId: 'chat:fake-group' }, { id: k, chatId: 'chat:fake-group-two' }, first]);
    assert.deepEqual(r.chats, ['ref:aaaaaaaaaaaa', { ref: 'ref:bbbbbbbbbbbb', chatId: 'chat:fake-group' }]);
    const again = await addSeen(adb, id, { chats: ['ref:aaaaaaaaaaaa'], messages: [{ id: k, chatId: 'chat:fake-group' }] });
    assert.deepEqual([again.messages.length, again.chats.length], [1, 1]);
    const e = await ev(id);
    assert.deepEqual([e.seen.messages.length, e.seen.chats.length], [3, 2]);
    // Full at 200: what does not fit is not returned, so it is never shown.
    const many = Array.from({ length: 250 }, () => ({ id: freshKey(), chatId: 'chat:fake-group' }));
    assert.equal((await addSeen(adb, id, { messages: many })).messages.length, 197);
    assert.equal((await ev(id)).seen.messages.length, 200);
    assert.deepEqual(await addSeen(adb, 'evt:20261209-nosuchevent', { messages: many }), { messages: [], chats: [] });
  });

  // --- The same flow as the least-privileged users ------------------------------------------------

  test('as ottis_tools: intake (stream and poll), talk lines, take, a claimed call and its replay, done', async (t) => {
    if (skips.tools) return t.skip(skips.tools);
    const tapp = await makeApp(() => users.tools.db(TEST_DB));
    try {
      tapp.intake.start();
      const r = await inject();
      await until(async () => (await ev(r.eventId)).status === 'queued');
      await line(carlosId);
      await until(async () => (await events().countDocuments({ kind: 'carlos-session', status: 'queued' })) === 1);
      const id = (await tapp.take()).json.event_id;
      assert.equal(id, r.eventId);
      const first = await tapp.call(id, 'toolu_t1', 'send_message', reply);
      assert.equal(first.json.is_error, false);
      assert.deepEqual((await tapp.call(id, 'toolu_t1', 'send_message', reply)).json, first.json);
      assert.equal((await tapp.post(`events/${id}/model-call`)).status, 200);
      assert.equal((await tapp.post(`events/${id}/done`, RAW.loop, { outcome: 'acted' })).status, 200);
    } finally {
      await tapp.close();
    }
  });

  test('as ottis_inject: inserts events and reads the policy on ottis_test; cannot read, change or remove an event, or touch anything else', async (t) => {
    if (skips.inject) return t.skip(skips.inject);
    const d = users.inject.db(TEST_DB);
    const r = await inject({}, {}, d);
    assert.equal(r.woken, true);
    assert.equal((await ev(r.eventId)).source, 'injector');
    const unauthorized = (e) => e?.code === 13;
    await assert.rejects(d.collection('events').findOne({}), unauthorized);
    await assert.rejects(d.collection('events').updateOne({ _id: r.eventId }, { $set: { 'raw.sender': WA.carlos } }), unauthorized);
    await assert.rejects(d.collection('events').deleteOne({ _id: r.eventId }), unauthorized);
    for (const name of ['ottistools_actions', 'ottistools_talk', 'ottistools_audit', 'betterauth_user', 'betterauth_apikey', 'ottismanager_alerts']) {
      await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
      await assert.rejects(d.collection(name).insertOne({ at: new Date() }), unauthorized, name);
    }
    await assert.rejects(d.collection('rules').updateOne({}, { $set: { priority: 1 } }), unauthorized);
    await assert.rejects(d.collection('events').createIndex({ raw: 1 }), unauthorized);
  });
});
