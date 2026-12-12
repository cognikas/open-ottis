// Integration: the seed's guarded write (db/policy-write.js, by: seed) against the database
// ottis_test, with the seed's own comparison and writes on the fake plan. Skipped unless
// OTTIS_TEST_DB=1 (pnpm test:db). The proposal side of the same writer: policy-write.test.js.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { PolicyWriteRefused, readStored, readVersion, writePolicy } from '../../db/policy-write.js';
import proposalsMigration from '../../db/migrations/0005-proposals.js';
import { compareWithStored, writeOps } from '../../seed/index.js';
import { plan } from '../seed/helpers.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const OLD = '2026-12-01T12:00:00.000Z';
const NOW = '2026-12-08T12:00:00.000Z';
const COLLECTIONS = ['chats'];
const NEW_ID = 'chat:fake-friend';
const CHANGED_ID = 'chat:fake-team';

describe('db seed write (ottis_test)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
  let client;
  let db;
  const planned = { chats: plan().docs.chats };
  const ops = (stored) => writeOps(compareWithStored(planned, stored), NOW);
  const recheck = async (stored) => ({ ops: ops(stored), blockers: [] });
  const refused = (code) => (e) => e instanceof PolicyWriteRefused && e.code === code;
  const writeSeed = (c, dbName, input) => writePolicy(c, dbName, { ...input, by: { kind: 'seed' }, now: NOW });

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
  });

  after(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  // The database as an earlier seed left it: every planned chat but one, and one with another kind.
  beforeEach(async () => {
    await db.dropDatabase();
    const docs = structuredClone(planned.chats)
      .filter((d) => d._id !== NEW_ID)
      .map((d) => ({ ...d, createdAt: OLD, updatedAt: OLD, ...(d._id === CHANGED_ID ? { kind: 'an older kind' } : {}) }));
    await db.collection('chats').insertMany(docs);
    // The policy version document (migration 0005), which every policy write bumps.
    await proposalsMigration.up(db);
  });

  test('the writes go through when the database is as it was read', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    assert.deepEqual(expected.chats.map((o) => o.id).sort(), [NEW_ID, CHANGED_ID].sort());
    const { counts, version } = await writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck });
    assert.deepEqual(counts, { chats: 2 });
    assert.equal(version, 1);
    const meta = await readVersion(db);
    assert.equal(meta.n, 1);
    assert.deepEqual(meta.by, { kind: 'seed' });
    assert.equal(meta.at, NOW);
    // A seed write records no proposal.
    assert.equal(meta.applied, undefined);
    assert.equal(await db.collection('policy_applied').countDocuments({}), 0);
    const changed = await db.collection('chats').findOne({ _id: CHANGED_ID });
    assert.equal(changed.updatedAt, NOW);
    assert.notEqual(changed.kind, 'an older kind');
    assert.ok(await db.collection('chats').findOne({ _id: NEW_ID }));
  });

  test('a document changed after the plan was made: refused, nothing written', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    await db.collection('chats').updateOne({ _id: CHANGED_ID }, { $set: { kind: 'set by someone else', updatedAt: '2026-12-08T11:00:00.000Z' } });
    await assert.rejects(writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck }), refused('database-changed'));
    assert.equal(await db.collection('chats').findOne({ _id: NEW_ID }), null);
    assert.equal((await db.collection('chats').findOne({ _id: CHANGED_ID })).kind, 'set by someone else');
  });

  test('a blocker found on the re-read: refused, nothing written', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    const blocked = async (stored) => ({ ops: ops(stored), blockers: ['widening-change'] });
    await assert.rejects(writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck: blocked }), refused('blocked'));
    assert.equal(await db.collection('chats').findOne({ _id: NEW_ID }), null);
  });

  test('a write that lands after the snapshot conflicts; the retry sees it and refuses', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    let calls = 0;
    const racing = async (stored) => {
      calls += 1;
      // Outside the transaction, after its snapshot was read: the first attempt still sees the old state.
      if (calls === 1) await db.collection('chats').updateOne({ _id: CHANGED_ID }, { $set: { kind: 'raced in', updatedAt: '2026-12-08T11:30:00.000Z' } });
      return recheck(stored);
    };
    await assert.rejects(writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck: racing }), refused('database-changed'));
    assert.equal(calls, 2, 'the first attempt hit a write conflict and was run again');
    assert.equal(await db.collection('chats').findOne({ _id: NEW_ID }), null, 'the first attempt was rolled back');
    assert.equal((await db.collection('chats').findOne({ _id: CHANGED_ID })).kind, 'raced in');
  });

  test('a planned-new document inserted by someone else after the snapshot: refused, theirs kept', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    let calls = 0;
    const racing = async (stored) => {
      calls += 1;
      if (calls === 1) await db.collection('chats').insertOne({ _id: NEW_ID, name: 'inserted by someone else' });
      return recheck(stored);
    };
    await assert.rejects(writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck: racing }), refused('database-changed'));
    assert.equal((await db.collection('chats').findOne({ _id: NEW_ID })).name, 'inserted by someone else');
    assert.equal((await db.collection('chats').findOne({ _id: CHANGED_ID })).kind, 'an older kind', 'the update in the same transaction was rolled back');
  });
  test('without the version document (migration 0005 not run): refused, nothing written', async () => {
    await db.collection('policy_meta').deleteMany({});
    const expected = ops(await readStored(db, COLLECTIONS));
    await assert.rejects(writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck }), refused('version-missing'));
    assert.equal(await db.collection('chats').findOne({ _id: NEW_ID }), null);
  });

  test('a version bump after the snapshot (another writer) conflicts; the retry sees the new version and writes', async () => {
    const expected = ops(await readStored(db, COLLECTIONS));
    const seen = [];
    const racing = async (stored, version) => {
      seen.push(version.n);
      // Another policy writer commits between our snapshot and our commit, touching only the version.
      if (seen.length === 1) await db.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } });
      return recheck(stored);
    };
    const { version } = await writeSeed(client, TEST_DB, { collections: COLLECTIONS, expected, recheck: racing });
    assert.deepEqual(seen, [0, 1], 'the first attempt conflicted on the version and ran again on the new one');
    assert.equal(version, 2);
  });
});
