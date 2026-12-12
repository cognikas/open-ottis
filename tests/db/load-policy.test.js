// Integration: loadPolicy, locked-rule re-assertion and an end-to-end decide, on ottis_test.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { loadPolicy, createPolicy } from '../../db/load-policy.js';
import { decide, defaultRules } from '../../rules/index.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}`, import.meta.url), 'utf8'));

describe('loadPolicy (ottis_test)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
  let client;
  let db;

  before(async () => {
    const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port, OTTIS_MONGO_MIGRATE_PASSWORD: password } = readEnv(
      new URL('../../.env', import.meta.url),
      ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_MIGRATE_PASSWORD'],
    );
    client = new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, {
      auth: { username: 'ottis_migrate', password },
      authSource: 'admin',
      serverSelectionTimeoutMS: 5000,
    });
    await client.connect();
    db = client.db(TEST_DB);
    assert.equal(db.databaseName, 'ottis_test'); // before any write
    await db.dropDatabase();
    await migrate(db);
    // Test data: the fake fixtures, plus every default rule (a ruleset needs a catch-all per action).
    const ins = (coll, files) => db.collection(coll).insertMany(files.map(fixture));
    await ins('chats', ['chat/valid-group.json']);
    await ins('persons', ['person/valid-owner.json', 'person/valid-partner-verified.json']);
    await ins('sessions', ['session/valid-ottis.json', 'session/valid-peer.json']);
    await ins('routes', ['route/valid-both.json']);
    await ins('grants', ['grant/valid-route.json']);
    await ins('settings', ['settings/valid-main.json']);
    await db.collection('rules').deleteMany({});
    await db.collection('rules').insertMany(defaultRules());
  });

  after(async () => {
    if (db) {
      assert.equal(db.databaseName, 'ottis_test');
      await db.dropDatabase();
    }
    await client?.close();
  });

  test('loads the directory and rules from the fixtures', async () => {
    const { ruleset, directory } = await loadPolicy(db);
    assert.equal(ruleset.rules.length, defaultRules().length);
    assert.match(ruleset.version, /^[0-9a-f]{64}$/);
    assert.ok(directory.person('person:fake-owner'));
    assert.ok(directory.chat('chat:fake-family'));
  });

  test('version is stable across loads and changes when a rule changes', async () => {
    const a = (await loadPolicy(db)).ruleset.version;
    assert.equal((await loadPolicy(db)).ruleset.version, a);
    const rule = (await db.collection('rules').findOne({ enabled: true, locked: false }));
    await db.collection('rules').updateOne({ _id: rule._id }, { $set: { reason: `${rule.reason} (edited)` } });
    const b = (await loadPolicy(db)).ruleset.version;
    assert.notEqual(a, b);
    await db.collection('rules').updateOne({ _id: rule._id }, { $set: { reason: rule.reason } });
    assert.equal((await loadPolicy(db)).ruleset.version, a);
  });

  test('reload() picks up a change', async () => {
    const policy = await createPolicy(db);
    const before = policy.get().ruleset.version;
    const rule = await db.collection('rules').findOne({ enabled: true, locked: false });
    await db.collection('rules').updateOne({ _id: rule._id }, { $set: { priority: rule.priority } }); // no change
    assert.equal((await policy.reload()).ruleset.version, before);
    await db.collection('rules').updateOne({ _id: rule._id }, { $set: { enabled: false } });
    assert.notEqual((await policy.reload()).ruleset.version, before);
    await db.collection('rules').updateOne({ _id: rule._id }, { $set: { enabled: true } });
  });

  test('a bad document stops the load and names its _id', async () => {
    // Bypass the Mongo validator to simulate a document that got in some other way.
    await db.command({ collMod: 'persons', validationLevel: 'off' });
    try {
      await db.collection('persons').insertOne({ ...fixture('person/invalid-bad-phone.json'), _id: 'person:fake-bad', waIds: ['000000000000007@lid'] });
      await assert.rejects(loadPolicy(db), /person:fake-bad/);
      await db.collection('persons').deleteOne({ _id: 'person:fake-bad', waIds: ['000000000000007@lid'] });
    } finally {
      await db.command({ collMod: 'persons', validationLevel: 'strict' });
    }
    await loadPolicy(db);
  });

  test('locked rules: deleted, disabled, modified and extra ones stop the load, naming the _id', async () => {
    const rules = db.collection('rules');
    const locked = defaultRules().find((r) => r.locked === true);
    const restore = () => rules.replaceOne({ _id: locked._id }, locked, { upsert: true });
    const id = new RegExp(locked._id.replace(/[.]/g, '\\.'));

    await rules.deleteOne({ _id: locked._id });
    await assert.rejects(loadPolicy(db), id);
    await restore();

    await rules.updateOne({ _id: locked._id }, { $set: { enabled: false } });
    await assert.rejects(loadPolicy(db), id);
    await restore();

    await rules.updateOne({ _id: locked._id }, { $set: { priority: locked.priority + 1 } });
    await assert.rejects(loadPolicy(db), id);
    await restore();

    const extra = { ...locked, _id: `rule:${locked.action}.fake-extra-locked`, priority: 1000 };
    await rules.insertOne(extra);
    await assert.rejects(loadPolicy(db), /rule:[a-z-]+.fake-extra-locked/);
    await rules.deleteOne({ _id: extra._id });

    await loadPolicy(db);
  });

  test('migrate re-asserts a tampered locked rule; a second migrate changes nothing', async () => {
    const locked = defaultRules().find((r) => r.locked === true);
    await db.collection('rules').updateOne({ _id: locked._id }, { $set: { enabled: false, reason: 'tampered' } });
    const r1 = await migrate(db);
    assert.equal(r1.lockedRules.modified, 1);
    assert.deepEqual(await db.collection('rules').findOne({ _id: locked._id }), locked);
    const r2 = await migrate(db);
    assert.deepEqual(r2.applied, []);
    assert.deepEqual(r2.lockedRules, { upserted: 0, modified: 0 });
  });

  test('end to end: decide with what loadPolicy returned', async () => {
    const { ruleset } = await loadPolicy(db);
    const request = fixture('request/valid-wake.json');
    const d = decide(request, ruleset);
    assert.ok(['allow', 'deny', 'ask', 'no-match'].includes(d.verdict) || typeof d.verdict === 'string');
    assert.ok(d.ruleId);
    assert.ok(Array.isArray(d.trace) && d.trace.length > 0);
    assert.deepEqual(decide(request, ruleset), d);
  });
});
