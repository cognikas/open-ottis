// Integration: migrations, validators and indexes against the database ottis_test.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, like db-ping.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate, loadMigrations } from '../../db/migrate.js';
import proposalBefore from '../../db/migrations/0006-proposal-before.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}`, import.meta.url), 'utf8'));

describe('db migrate (ottis_test)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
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
  });

  after(async () => {
    if (db) {
      assert.equal(db.databaseName, 'ottis_test');
      await db.dropDatabase();
    }
    await client?.close();
  });

  test('migrations apply, in order', async () => {
    const r = await migrate(db);
    assert.deepEqual(r.applied, ['0001-collections', '0002-indexes', '0003-session-aliases-unique', '0004-panel-collections', '0005-proposals', '0006-proposal-before', '0007-tools-collections', '0008-session-indexes', '0009-read-views']);
    const rec = await db.collection('migrations').find({ _id: { $ne: 'validators' } }).sort({ _id: 1 }).toArray();
    assert.deepEqual(rec.map((d) => d._id), r.applied);
    assert.ok(rec.every((d) => d.appliedAt instanceof Date && /^[0-9a-f]{64}$/.test(d.checksum) && d.checksumAlgo === 'file-sha256'));
    const v = await db.collection('migrations').findOne({ _id: 'validators' });
    assert.equal(v.modelHash, r.validators.modelHash);
  });

  test('a second run is a no-op', async () => {
    const before = await db.collection('migrations').find().sort({ _id: 1 }).toArray();
    const r = await migrate(db);
    assert.deepEqual(r.applied, []);
    const after = await db.collection('migrations').find().sort({ _id: 1 }).toArray();
    assert.deepEqual(after.filter((d) => d._id !== 'validators'), before.filter((d) => d._id !== 'validators'));
  });

  test('validators accept a valid fixture and reject an invalid one', async () => {
    const persons = db.collection('persons');
    await persons.insertOne(fixture('person/valid-owner.json'));
    await assert.rejects(persons.insertOne(fixture('person/invalid-bad-phone.json')), { code: 121 });
    const chats = db.collection('chats');
    await chats.insertOne(fixture('chat/valid-group.json'));
    await assert.rejects(chats.insertOne(fixture('chat/invalid-unknown-mode.json')), { code: 121 });
    const info = (await db.listCollections({ name: 'persons' }).toArray())[0].options;
    assert.equal(info.validationLevel, 'strict');
    assert.equal(info.validationAction, 'error');
  });

  test('indexes exist, including the unique partial index on persons', async () => {
    const names = async (c) => (await db.collection(c).indexes()).map((i) => i.name);
    assert.deepEqual((await names('chats')).sort(), ['_id_', 'monitoring_mode', 'personId', 'waIds_unique'].sort());
    assert.ok((await names('routes')).includes('chatId_sessionId_unique'));
    assert.ok((await names('rules')).includes('action_enabled_priority'));
    const idx = (await db.collection('persons').indexes()).find((i) => i.name === 'trust_carlos_unique');
    assert.ok(idx.unique);
    assert.deepEqual(idx.partialFilterExpression, { trust: 'carlos-whatsapp' });
    // A second the owner is refused; a second non-owner person is fine.
    const owner = fixture('person/valid-owner.json');
    await assert.rejects(
      db.collection('persons').insertOne({ ...owner, _id: 'person:fake-second', waIds: ['000000000000009@lid'] }),
      { code: 11000 },
    );
    const other = fixture('person/valid-partner-verified.json');
    await db.collection('persons').insertOne(other);
    await db.collection('persons').insertOne({ ...other, _id: 'person:fake-other', waIds: ['000000000000008@lid'] });
  });

  test('session aliases are unique; sessions without aliases do not collide', async () => {
    const sessions = db.collection('sessions');
    const peer = fixture('session/valid-peer.json');
    await sessions.insertOne({ ...peer, _id: 'session:fake-a', name: 'fake-a', aliases: ['shared-alias'] });
    await assert.rejects(
      sessions.insertOne({ ...peer, _id: 'session:fake-b', name: 'fake-b', aliases: ['shared-alias'] }),
      { code: 11000 },
    );
    for (const n of ['c', 'd']) {
      const { aliases, ...noAliases } = peer;
      await sessions.insertOne({ ...noAliases, _id: `session:fake-${n}`, name: `fake-${n}` });
    }
    const names = (await sessions.indexes()).map((x) => x.name);
    assert.ok(names.includes('aliases_unique') && !names.includes('aliases'));
  });

  test('the panel collections exist with their indexes and TTLs (0004)', async () => {
    const list = JSON.parse(readFileSync(new URL('../../db/panel-collections.json', import.meta.url), 'utf8'));
    const names = [...Object.values(list.betterAuth), ...Object.values(list.panel)];
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const n of names) assert.ok(existing.has(n), n);
    const idx = async (c, name) => (await db.collection(c).indexes()).find((i) => i.name === name);
    assert.equal((await idx('ottismanager_audit', 'at_ttl_180d')).expireAfterSeconds, 180 * 24 * 60 * 60);
    assert.equal((await idx('betterauth_session', 'expiresAt_ttl')).expireAfterSeconds, 0);
    assert.equal((await idx('betterauth_user', 'email_unique')).unique, true);
    assert.ok(await idx('betterauth_apikey', 'key'));
  });

  test('proposals, attempt slots, the policy version and the applied record (0005): validators, one open proposal per document, version 0', async () => {
    const idx = async (c, name) => (await db.collection(c).indexes()).find((i) => i.name === name);
    assert.equal((await idx('ottismanager_proposals', 'at_ttl_180d')).expireAfterSeconds, 180 * 24 * 60 * 60);
    const open = await idx('ottismanager_proposals', 'open_per_doc_unique');
    assert.equal(open.unique, true);
    assert.deepEqual(open.partialFilterExpression, { status: { $in: ['pending', 'approved'] } });
    const meta = await db.collection('policy_meta').findOne({ _id: 'version' });
    assert.equal(meta.n, 0);
    assert.deepEqual(meta.by, { kind: 'migration', id: '0005-proposals' });
    const at = new Date('2026-12-08T12:00:00.000Z');
    const proposal = (n, status) => ({
      _id: `proposal:20261208-fake00000${n}`,
      at,
      expiresAt: at,
      by: { kind: 'user', id: 'fake-user-1', role: 'admin' },
      op: 'update',
      collection: 'chats',
      docId: 'chat:fake-team',
      base: '2026-12-01T12:00:00.000Z',
      baseDigest: 'a'.repeat(64),
      change: { set: { kind: 'work' } },
      reason: 'fake reason',
      review: {},
      status,
    });
    const proposals = db.collection('ottismanager_proposals');
    await proposals.insertOne(proposal(1, 'pending'));
    await assert.rejects(proposals.insertOne(proposal(2, 'approved')), { code: 11000 });
    await proposals.insertOne(proposal(3, 'rejected'));
    await assert.rejects(proposals.insertOne({ ...proposal(4, 'withdrawn'), op: 'delete' }), { code: 121 });
    await assert.rejects(proposals.insertOne({ ...proposal(5, 'withdrawn'), collection: 'migrations' }), { code: 121 });
    await assert.rejects(proposals.insertOne({ ...proposal(6, 'withdrawn'), extra: 1 }), { code: 121 });
    await proposals.deleteMany({});
    // The version document carries no list of applied proposals: that is policy_applied.
    assert.equal(meta.applied, undefined);
    assert.equal((await idx('policy_applied', 'at_ttl_180d')).expireAfterSeconds, 180 * 24 * 60 * 60);
    const applied = db.collection('policy_applied');
    await applied.insertOne({ _id: 'proposal:20261208-fake000001', at, version: 1 });
    await assert.rejects(applied.insertOne({ _id: 'proposal:20261208-fake000001', at, version: 2 }), { code: 11000 });
    await assert.rejects(applied.insertOne({ _id: 'not-a-proposal', at, version: 1 }), { code: 121 });
    await assert.rejects(applied.insertOne({ _id: 'proposal:20261208-fake000002', at: at.toISOString(), version: 1 }), { code: 121 });
    await applied.deleteMany({});
    // The attempt slots: an _id and a date only, kept 2 days.
    assert.equal((await idx('ottismanager_proposal_attempts', 'at_ttl_2d')).expireAfterSeconds, 2 * 24 * 60 * 60);
    const attempts = db.collection('ottismanager_proposal_attempts');
    await attempts.insertOne({ _id: 'token:fake-token-1:2026-12-08#00', at });
    await assert.rejects(attempts.insertOne({ _id: 'token:fake-token-1:2026-12-08#00', at }), { code: 11000 });
    await assert.rejects(attempts.insertOne({ _id: 'token:fake-token-1:2026-12-08#01', at, code: 'locked-rule' }), { code: 121 });
    await attempts.deleteMany({});
  });

  test("a proposal may record the values it replaces (0006): before is an object; nothing else of 0005's validator changes", async () => {
    const at = new Date('2026-12-08T12:00:00.000Z');
    const proposal = (n, extra) => ({
      _id: `proposal:20261208-fakebefor${n}`,
      at,
      expiresAt: at,
      by: { kind: 'user', id: 'fake-user-1', role: 'admin' },
      op: 'update',
      collection: 'rules',
      docId: `rule:wake.fake-${n}`,
      base: null,
      baseDigest: null,
      change: { set: { priority: 905 } },
      reason: 'fake reason',
      review: {},
      status: 'withdrawn',
      ...extra,
    });
    const proposals = db.collection('ottismanager_proposals');
    await proposals.insertOne(proposal(1, { before: { priority: 900 } }));
    await proposals.insertOne(proposal(2, { before: {} }));
    await proposals.insertOne(proposal(3, {})); // made before 0006: none recorded
    await assert.rejects(proposals.insertOne(proposal(4, { before: 'priority 900' })), { code: 121 });
    await assert.rejects(proposals.insertOne(proposal(5, { before: [900] })), { code: 121 });
    await assert.rejects(proposals.insertOne(proposal(6, { extra: 1 })), { code: 121 });
    await assert.rejects(proposals.insertOne(proposal(7, { status: 'nothing' })), { code: 121 });
    // Running it again changes nothing.
    const schemaOf = async () => (await db.listCollections({ name: 'ottismanager_proposals' }).toArray())[0].options.validator.$jsonSchema;
    const once = await schemaOf();
    await proposalBefore.up(db);
    assert.deepEqual(await schemaOf(), once);
    assert.deepEqual(once.properties.before, { bsonType: 'object' });
    await proposals.deleteMany({});
  });

  test('a changed checksum stops the run', async () => {
    const real = await loadMigrations();
    const tampered = real.map((m, i) => (i === 0 ? { ...m, checksum: 'f'.repeat(64) } : m));
    await assert.rejects(migrate(db, { migrations: tampered }), /0001-collections changed after it was applied/);
  });

  test('an applied migration missing from disk stops the run', async () => {
    const real = await loadMigrations();
    await assert.rejects(migrate(db, { migrations: real.slice(0, 2) }), /0003-session-aliases-unique was applied but is missing/);
  });

  test('a record without checksumAlgo stops the run', async () => {
    await db.collection('migrations').updateOne({ _id: '0002-indexes' }, { $unset: { checksumAlgo: '' } });
    await assert.rejects(migrate(db), /0002-indexes has no file-sha256 checksum record/);
    await db.collection('migrations').updateOne({ _id: '0002-indexes' }, { $set: { checksumAlgo: 'file-sha256' } });
    assert.deepEqual((await migrate(db)).applied, []);
  });
});
