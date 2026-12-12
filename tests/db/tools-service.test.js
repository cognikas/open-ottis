// The tools service's Mongo work (docs/phase-2b.md §2, §3, §5.8, §14) on ottis_test under migration 0007's validators, run as ottis_migrate and as ottis_tools
// (skipped until that user exists): the token step, one audit entry per call, the policy loaded, reloaded and failing closed.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MongoClient, ObjectId } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { hashToken } from '../../auth/tokens.js';
import { defaultRules } from '../../rules/index.js';
import { alertRaiser } from '../../tools/alerts.ts';
import { auditWriter } from '../../tools/audit.ts';
import { runCall } from '../../tools/call.ts';
import { createPolicyHolder } from '../../tools/policy.ts';
import { createTokenGate } from '../../tools/tokens.ts';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const DAY = 24 * 60 * 60 * 1000;
const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}`, import.meta.url), 'utf8'));
const LOOP = { kind: 'loop', scope: 'tools:loop', route: 'call' };
// Fake tokens, built at run time.
const RAW = { loop: `ottis_${'L'.repeat(64)}`, loop2: `ottis_${'M'.repeat(64)}`, stranger: `ottis_${'Z'.repeat(64)}` };
const bearer = (raw) => `Bearer ${raw}`;
const HASH_KEY = `fake-audit-key-${'k'.repeat(24)}`;

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

describe('the tools service on ottis_test', { skip: SKIP }, () => {
  let admin;
  let adb;
  const users = {};
  const skips = {};
  let ownerId;
  let loopId;

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_TOOLS_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    adb = admin.db(TEST_DB);
    assert.equal(adb.databaseName, 'ottis_test'); // before any write
    await adb.dropDatabase();
    await migrate(adb);
    // The policy: the fake fixtures and every default rule.
    const ins = (coll, files) => adb.collection(coll).insertMany(files.map(fixture));
    await ins('chats', ['chat/valid-group.json']);
    await ins('persons', ['person/valid-owner.json', 'person/valid-partner-verified.json']);
    await ins('sessions', ['session/valid-ottis.json', 'session/valid-peer.json']);
    await ins('routes', ['route/valid-both.json']);
    await ins('grants', ['grant/valid-route.json']);
    await ins('settings', ['settings/valid-main.json']);
    await adb.collection('rules').deleteMany({});
    await adb.collection('rules').insertMany(defaultRules());
    // A superadmin and a loop token, as Better Auth stores them (the reference as an ObjectId).
    ownerId = new ObjectId();
    loopId = new ObjectId();
    await adb.collection('betterauth_user').insertOne({ _id: ownerId, email: 'fake-tools-owner@example.test', name: 'Fake owner', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    await adb.collection('betterauth_apikey').insertOne({
      _id: loopId,
      key: hashToken(RAW.loop),
      configId: 'loop',
      referenceId: ownerId,
      name: 'Fake loop',
      enabled: true,
      expiresAt: new Date(Date.now() + 10 * DAY),
      permissions: JSON.stringify({ tools: ['loop'] }),
      metadata: JSON.stringify({ sessionId: 'session:ottis' }),
      lastRequest: null,
      requestCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    users.migrate = admin;
    const password = env.OTTIS_MONGO_TOOLS_PASSWORD;
    if (!password || password.length < 16) skips.tools = 'OTTIS_MONGO_TOOLS_PASSWORD is not in .env (and mongo-init has not created ottis_tools)';
    else {
      const client = connect('ottis_tools', password);
      try {
        await client.connect();
        await client.db(TEST_DB).collection('ottistools_state').findOne({});
        await client.db(TEST_DB).collection('betterauth_apikey').findOne({});
        users.tools = client;
      } catch {
        await client.close();
        skips.tools = 'ottis_tools cannot sign in, or has an older role: run mongo-init again';
      }
    }
  });

  after(async () => {
    if (adb) {
      assert.equal(adb.databaseName, 'ottis_test');
      await adb.dropDatabase();
    }
    await users.tools?.close();
    await admin?.close();
  });

  // Each run starts from the same state: no counts, audit, alerts or extra tokens.
  async function reset() {
    for (const c of ['ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts']) await adb.collection(c).deleteMany({});
    await adb.collection('betterauth_apikey').deleteMany({ _id: { $ne: loopId } });
    await adb.collection('policy_meta').updateOne({ _id: 'version' }, { $set: { n: 0 } });
  }

  for (const who of ['migrate', 'tools']) {
    describe(`as ottis_${who}`, () => {
      let db;
      before(async () => {
        if (skips[who]) return;
        await reset();
        db = users[who].db(TEST_DB);
      });
      const gateAt = (now) => createTokenGate({ db: () => db, audit: auditWriter(() => db), raise: alertRaiser(() => db), now: () => now });

      test('the token step: verified with find only, counted, audited once a minute', async (t) => {
        if (skips[who]) return t.skip(skips[who]);
        const now = Date.now();
        const before = await adb.collection('betterauth_apikey').findOne({ _id: loopId });
        const gate = gateAt(now);
        for (let i = 0; i < 3; i += 1) assert.equal((await gate.check(bearer(RAW.loop), LOOP)).ok, true);
        assert.deepEqual(await adb.collection('betterauth_apikey').findOne({ _id: loopId }), before, 'no lastRequest, no count, nothing written');
        const count = await adb.collection('ottistools_ratelimit').findOne({ _id: { $regex: `^tok:${loopId}:` } });
        assert.equal(count.n, 3);
        assert.ok(count.at instanceof Date);
        // A restart keeps the count.
        assert.equal((await gateAt(now).check(bearer(RAW.loop), LOOP)).ok, true);
        assert.equal((await adb.collection('ottistools_ratelimit').findOne({ _id: count._id })).n, 4);
        assert.equal(await adb.collection('ottistools_audit').countDocuments({ type: 'token.use' }), 1);
      });

      test('refusals: a summary entry a minute, a burst raises tools.token-denied-burst once', async (t) => {
        if (skips[who]) return t.skip(skips[who]);
        const now = Date.now();
        const gate = gateAt(now);
        for (let i = 0; i < 12; i += 1) assert.equal((await gate.check(bearer(RAW.stranger), LOOP)).reason, 'unknown');
        assert.equal(await gate.flushDenied(now + 60_000), 1);
        const summary = await adb.collection('ottistools_audit').findOne({ type: 'token.denied.summary' });
        assert.equal(summary.total, 12);
        assert.deepEqual(summary.counts, { unknown: 12 });
        assert.equal(await adb.collection('ottismanager_alerts').countDocuments({ type: 'tools.token-denied-burst' }), 1);
      });

      test('token.loop-expiring: once per token, across restarts', async (t) => {
        if (skips[who]) return t.skip(skips[who]);
        assert.equal(await gateAt(Date.now()).checkExpiring(), 1, 'the loop token expires in 10 days');
        assert.equal(await gateAt(Date.now()).checkExpiring(), 0);
        const alert = await adb.collection('ottismanager_alerts').findOne({ type: 'token.loop-expiring' });
        assert.deepEqual(alert.ids, { tokenId: String(loopId), kind: 'loop' });
        assert.equal(alert.severity, 'warning');
        const marker = await adb.collection('ottistools_ratelimit').findOne({ _id: `once:token.loop-expiring:${loopId}` });
        assert.ok(marker.at instanceof Date, 'the marker passes the validator, and the TTL removes it after the token expires');
      });

      test('a call is audited once, accepted by the validator, without its text', async (t) => {
        if (skips[who]) return t.skip(skips[who]);
        const caller = { id: String(loopId), userId: String(ownerId), kind: 'loop', scopes: ['tools:loop'], sessionId: 'session:ottis' };
        const policy = { state: () => ({ ok: true, snapshot: null, version: 0, loadedAt: new Date() }), start: async () => undefined, poll: async () => undefined };
        const deps = { events: { check: async () => ({ ok: true, event: {} }) }, handlers: {}, policy, audit: auditWriter(() => db), raise: alertRaiser(() => db), hashKey: () => HASH_KEY, now: () => new Date() };
        const r = await runCall(deps, caller, { event_id: 'evt:20261209-fakeevt001', tool_use_id: 'toolu_fake1', name: 'send_message', input: { chat_id: 'chat:fake-family', text: 'Fake private words' } });
        assert.equal(r.body.content.error, 'unavailable');
        const entries = await adb.collection('ottistools_audit').find({ type: 'tool.call' }).toArray();
        assert.equal(entries.length, 1);
        assert.equal(entries[0].tool, 'send_message');
        assert.match(entries[0].inputHash, /^[0-9a-f]{64}$/);
        assert.equal(entries[0].replay, false);
        assert.ok(!JSON.stringify(entries).includes('Fake private words'));
        if (who === 'tools') await assert.rejects(db.collection('ottistools_audit').findOne({}), (e) => e.code === 13, 'append-only: not even read back');
      });

      test('the policy: loaded, reloaded on a version change, fail closed when a load is refused', async (t) => {
        if (skips[who]) return t.skip(skips[who]);
        const holder = createPolicyHolder({ db: () => db, raise: alertRaiser(() => db) });
        await holder.start();
        assert.equal(holder.state().ok, true);
        const first = holder.state().snapshot.ruleset.version;
        assert.ok(holder.state().snapshot.directory.chat('chat:fake-family'));
        const rule = await adb.collection('rules').findOne({ enabled: true, locked: false });
        await adb.collection('rules').updateOne({ _id: rule._id }, { $set: { enabled: false } });
        await adb.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } });
        await holder.poll();
        assert.equal(holder.state().ok, true);
        assert.notEqual(holder.state().snapshot.ruleset.version, first, 'reloaded on the new version');
        // A policy the loader refuses (a locked rule disabled): the reload fails, actions stop,
        // reads keep the last good policy.
        const locked = await adb.collection('rules').findOne({ locked: true });
        await adb.collection('rules').updateOne({ _id: locked._id }, { $set: { enabled: false } });
        await adb.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } });
        const err = console.error;
        console.error = () => undefined;
        try {
          await holder.poll();
        } finally {
          console.error = err;
        }
        assert.equal(holder.state().ok, false);
        assert.ok(holder.state().snapshot, 'the last good snapshot stays for reads');
        assert.equal(await adb.collection('ottismanager_alerts').countDocuments({ type: 'tools.policy-unavailable' }), 1);
        await adb.collection('rules').updateOne({ _id: locked._id }, { $set: { enabled: true } });
        await adb.collection('rules').updateOne({ _id: rule._id }, { $set: { enabled: true } });
        await holder.poll();
        assert.equal(holder.state().ok, true, 'recovers on the next poll');
        assert.equal(holder.state().snapshot.ruleset.version, first);
      });
    });
  }
});
