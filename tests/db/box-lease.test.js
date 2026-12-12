// Integration (docs/phase-2b.md §8, §15): the box client's lease and pause on real Mongo (ottis_test), two clients on two connections.
// Signs in as ottis_loop and ottis_tools when they exist, else as ottis_migrate (said in a diagnostic). Fake box on 127.0.0.1, never the real one.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { SLOT_ID, takeSlot } from '../../harness/box/state.js';
import { fakeBox, fakeClock, input, keyFile, makeClient, message, sendJson, until } from '../box/helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

describe('the box lease and pause on Mongo (ottis_test, two connections)', { skip: SKIP }, () => {
  let admin;
  let db;
  /** @type {Record<'loop' | 'tools', MongoClient>} */
  const conns = {};
  const signedInAs = {};
  let box;
  let key;
  /** Resolvers of the /v1/messages requests the fake box is holding. */
  const hold = [];
  const holding = async (req, res) => {
    await new Promise((resolve) => hold.push(resolve));
    sendJson(res, 200, message());
  };

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_LOOP_PASSWORD', 'OTTIS_MONGO_TOOLS_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    db = admin.db(TEST_DB);
    assert.equal(db.databaseName, 'ottis_test'); // before any write
    await db.dropDatabase();
    await migrate(db);
    for (const [role, username, password] of [
      ['loop', 'ottis_loop', env.OTTIS_MONGO_LOOP_PASSWORD],
      ['tools', 'ottis_tools', env.OTTIS_MONGO_TOOLS_PASSWORD],
    ]) {
      if (password && password.length >= 16) {
        const c = connect(username, password);
        try {
          await c.connect();
          await c.db(TEST_DB).collection('box_state').findOne({});
          conns[role] = c;
          signedInAs[role] = username;
          continue;
        } catch {
          await c.close();
        }
      }
      const c = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
      await c.connect();
      conns[role] = c;
      signedInAs[role] = 'ottis_migrate';
    }
    box = await fakeBox({ 'POST /v1/messages': holding });
    key = keyFile();
  });

  after(async () => {
    hold.splice(0).forEach((r) => r());
    await box?.close();
    key?.remove();
    if (db) {
      assert.equal(db.databaseName, 'ottis_test');
      await db.dropDatabase();
    }
    await Promise.all([admin?.close(), ...Object.values(conns).map((c) => c.close())]);
  });

  beforeEach(async () => {
    hold.splice(0).forEach((r) => r());
    box.handlers['POST /v1/messages'] = holding;
    box.requests.length = 0;
    await db.collection('box_state').deleteMany({});
  });

  /** Two clients, each on its own connection, sharing a clock (the lease's `until` is a value). */
  function clients(clock = fakeClock()) {
    const make = (role) => makeClient({ lan: box.url, key: key.file, state: conns[role].db(TEST_DB).collection('box_state'), clock, holder: role });
    return { loop: make('loop'), tools: make('tools'), clock };
  }

  const releaseHeld = () => hold.splice(0).forEach((r) => r());

  test('the holder runs; the other waits 30 s, then box-busy; the slot passes on after release', async (t) => {
    t.diagnostic(`signed in as ${signedInAs.loop} (loop) and ${signedInAs.tools} (tools)`);
    const { loop, tools, clock } = clients();
    const start = clock.now();
    const first = loop.client.call(input('loop'));
    await until(() => hold.length === 1);
    const slot = await db.collection('box_state').findOne({ _id: SLOT_ID });
    assert.equal(slot.holder, 'loop');
    assert.equal(slot.until.getTime(), start + 95_000);

    const busy = await tools.client.call(input('summary'));
    assert.equal(busy.code, 'box-busy');
    assert.ok(clock.now() - start >= 30_000);
    assert.equal(box.messages().length, 1, 'the second never sent');

    releaseHeld();
    assert.equal((await first).ok, true);
    assert.deepEqual(await db.collection('box_state').findOne({ _id: SLOT_ID }), { _id: SLOT_ID, holder: null, callId: null, until: null });

    const second = tools.client.call(input('summary'));
    await until(() => hold.length === 1);
    assert.equal((await db.collection('box_state').findOne({ _id: SLOT_ID })).holder, 'tools');
    releaseHeld();
    assert.equal((await second).ok, true);
    assert.equal(box.maxInFlight, 1);
  });

  test('both at once, in real time: one in flight at a time, both answered', async () => {
    const real = { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50))) };
    const a = makeClient({ lan: box.url, key: key.file, state: conns.loop.db(TEST_DB).collection('box_state'), holder: 'loop', ...real });
    const b = makeClient({ lan: box.url, key: key.file, state: conns.tools.db(TEST_DB).collection('box_state'), holder: 'tools', ...real });
    const pa = a.client.call(input('loop'));
    const pb = b.client.call(input('summary'));
    await until(() => hold.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(hold.length, 1, 'still one in flight');
    releaseHeld();
    await until(() => hold.length === 1);
    releaseHeld();
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.ok(ra.ok && rb.ok);
    assert.equal(box.messages().length, 2);
    assert.equal(box.maxInFlight, 1);
  });

  test('the slot operations on Mongo: a held slot collides (E11000 means busy), an expired one is taken', async () => {
    const col = conns.tools.db(TEST_DB).collection('box_state');
    const now = new Date(Date.UTC(2026, 11, 9, 15));
    const until = new Date(now.getTime() + 95_000);
    assert.equal(await takeSlot(conns.loop.db(TEST_DB).collection('box_state'), { holder: 'loop', callId: 'fake-call-a', now, until }), true);
    assert.equal(await takeSlot(col, { holder: 'tools', callId: 'fake-call-b', now, until }), false);
    assert.equal(await takeSlot(col, { holder: 'tools', callId: 'fake-call-b', now: new Date(until.getTime() + 1), until: new Date(until.getTime() + 95_001) }), true);
    assert.equal((await db.collection('box_state').findOne({ _id: SLOT_ID })).callId, 'fake-call-b');
    assert.equal(await takeSlot(col, { holder: 'tools', callId: 'fake-call-b', now, until: new Date(until.getTime() + 95_001) }), true, 'a retried take by the same call');
    assert.equal(await takeSlot(conns.loop.db(TEST_DB).collection('box_state'), { holder: 'loop', callId: 'fake-call-c', now, until }), false);
  });

  test("a take whose reply is lost: the write stands, the call fails (state), and the slot is released by its callId", async () => {
    const real = conns.loop.db(TEST_DB).collection('box_state');
    // The real collection, except that a slot take's reply never arrives after Mongo applied it.
    const lossy = {
      findOne: (...a) => real.findOne(...a),
      updateOne: (...a) => real.updateOne(...a),
      findOneAndUpdate: async (filter, update, options) => {
        const out = await real.findOneAndUpdate(filter, update, options);
        if (filter._id === SLOT_ID) throw new Error('fake: the reply was lost');
        return out;
      },
    };
    const { client } = makeClient({ lan: box.url, key: key.file, state: lossy, holder: 'loop' });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason], ['box-unavailable', 'state']);
    assert.equal(box.messages().length, 0);
    assert.deepEqual(await db.collection('box_state').findOne({ _id: SLOT_ID }), { _id: SLOT_ID, holder: null, callId: null, until: null });
  });

  test('a slow call keeps its lease: timed out after sending, the slot stays taken until the lease expires', async () => {
    const clock = fakeClock();
    const start = clock.now();
    const loop = makeClient({ lan: box.url, key: key.file, state: conns.loop.db(TEST_DB).collection('box_state'), clock, holder: 'loop', timeoutsMs: { loop: 800 } });
    const tools = makeClient({ lan: box.url, key: key.file, state: conns.tools.db(TEST_DB).collection('box_state'), clock, holder: 'tools' });
    assert.equal((await loop.client.call(input('loop'))).reason, 'timeout');
    const kept = await db.collection('box_state').findOne({ _id: SLOT_ID });
    assert.equal(kept.holder, 'loop');
    assert.equal(kept.until.getTime(), start + 800 + 5000);
    box.handlers['POST /v1/messages'] = (req, res) => sendJson(res, 200, message());
    assert.equal((await tools.client.call(input('summary'))).ok, true);
    assert.ok(clock.now() - start >= 800 + 5000, 'only once the lease ran out');
  });

  test('the pause is shared: 3 failures on one connection stop the other; one probe resumes', async () => {
    box.handlers['POST /v1/messages'] = (req, res) => sendJson(res, 500, { error: { code: 500, message: 'fake', type: 'server_error' } });
    const { loop, tools, clock } = clients();
    await loop.client.call(input('loop'));
    await tools.client.call(input('summary'));
    await loop.client.call(input('loop'));
    assert.equal(loop.alerts.length + tools.alerts.length, 1);
    const sent = box.requests.length;
    assert.equal((await tools.client.call(input('summary'))).code, 'box-paused');
    assert.equal(box.requests.length, sent);
    const health = await db.collection('box_state').findOne({ _id: 'health' });
    assert.equal(health.paused, true);
    assert.equal(health.failures, 3);

    clock.advance(60_000);
    const [a, b] = await Promise.all([loop.client.probe(), tools.client.probe()]);
    assert.equal(box.requests.slice(sent).filter((r) => r.path === '/health').length, 1, 'one probe between them');
    assert.ok(a.paused === false || b.paused === false);
    assert.equal([...loop.alerts, ...tools.alerts].filter((x) => x.type === 'box.resumed').length, 1);
    assert.deepEqual(await tools.client.status(), { paused: false, failures: 0, cause: null });
    loop.client.close();
    tools.client.close();
  });
});
