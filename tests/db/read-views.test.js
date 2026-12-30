// Integration (docs/phase-3.md §6): migration 0009's read-only views on ottis_test, then the listener's and the loop's
// roles through them as the real users (each suite skips, saying why, until its user exists with this init.js's role).
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { assertViews, migrate } from '../../db/migrate.js';
import readViews from '../../db/migrations/0009-read-views.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const AT = new Date('2026-12-10T15:00:00.000Z');
const STAMP = { createdAt: AT.toISOString(), updatedAt: AT.toISOString() };
const unauthorized = (e) => e?.code === 13;

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

const EVENT = { _id: 'evt:20261210-fakeview01', kind: 'wa-message', source: 'injector', at: AT, expiresAt: new Date(AT.getTime() + 86_400_000), dedupeKey: 'wa:chat:fake-group:3EB0AAAAAAAA0001', raw: { chat: '120363000000000001@g.us', sender: '000000000000011@lid', body: 'fake text no view shows' }, status: 'queued', chatId: 'chat:fake-group', addressed: true };
const action = (n, status) => ({ eventId: EVENT._id, toolUseId: `toolu_fakeview${n}`, tool: 'send_message', status, at: AT, sentAt: AT, chatId: 'chat:fake-group', sentKeys: status === 'sent' ? [`3EB0BBBBBBBB000${n}`] : [], text: 'fake answer no view shows' });
const person = (id, n, over) => ({ _id: id, name: `Fake ${id.split('-').pop()}`, waIds: [`00000000000009${n}@lid`], trust: 'allowlisted-person', excluded: false, ...STAMP, ...over });

describe('migration 0009: the read-only views (ottis_test)', { skip: SKIP }, () => {
  let admin;
  let db;
  const users = {};
  const skips = {};

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_LISTEN_PASSWORD', 'OTTIS_MONGO_LOOP_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    db = admin.db(TEST_DB);
    assert.equal(db.databaseName, 'ottis_test'); // before any write
    await db.dropDatabase();
    await migrate(db);
    // a reminder of the same chat: not a WhatsApp message, so not in listen_events
    await db.collection('events').insertMany([EVENT, { ...EVENT, _id: 'evt:20261210-fakeview02', kind: 'reminder', source: 'tools', dedupeKey: 'rem:fake:1', raw: { chatId: 'chat:fake-group', addressed: true, note: 'fake note' } }]);
    await db.collection('ottistools_actions').insertMany([action(1, 'sent'), action(2, 'drafted'), action(3, 'failed')]);
    await db.collection('persons').insertMany([person('person:fake-partner', 1), person('person:fake-owner', 2, { trust: 'carlos-whatsapp' })]);
    // the schema forbids a name on an excluded person; one that has a name anyway must still stay out of the view
    await db.collection('persons').insertOne(person('person:fake-away', 3, { excluded: true }), { bypassDocumentValidation: true });
    for (const [key, username, password, envName, probe] of [
      ['listen', 'ottis_listen', env.OTTIS_MONGO_LISTEN_PASSWORD, 'OTTIS_MONGO_LISTEN_PASSWORD', (d) => d.collection('listen_events').findOne({})],
      ['loop', 'ottis_loop', env.OTTIS_MONGO_LOOP_PASSWORD, 'OTTIS_MONGO_LOOP_PASSWORD', (d) => d.collection('loop_names').findOne({})],
    ]) {
      if (!password || password.length < 16) {
        skips[key] = `${envName} is not in .env (and mongo-init has not created ${username})`;
        continue;
      }
      const client = connect(username, password);
      try {
        await client.connect();
        await probe(client.db(TEST_DB));
        users[key] = client;
      } catch {
        await client.close();
        skips[key] = `${username} cannot sign in, or has an older role: run mongo-init again`;
      }
    }
  });

  after(async () => {
    if (db) {
      assert.equal(db.databaseName, 'ottis_test');
      await db.dropDatabase();
    }
    await Promise.all([admin?.close(), ...Object.values(users).map((c) => c.close())]);
  });

  test('three views, each on its collection with its pipeline as written', async () => {
    for (const [name, { viewOn, pipeline }] of Object.entries(readViews.views)) {
      const [info] = await db.listCollections({ name }).toArray();
      assert.equal(info?.type, 'view', name);
      assert.equal(info.options.viewOn, viewOn, name);
      assert.deepEqual(info.options.pipeline, pipeline, name);
    }
  });

  test("what each view shows: sent actions only, WhatsApp messages' follow-up fields, the names the prompt lists", async () => {
    assert.deepEqual(await db.collection('listen_sent_actions').find().toArray(), [{ chatId: 'chat:fake-group', eventId: EVENT._id, sentKeys: ['3EB0BBBBBBBB0001'], sentAt: AT, status: 'sent' }]);
    assert.deepEqual(await db.collection('listen_events').find().toArray(), [{ _id: EVENT._id, at: AT, raw: { sender: EVENT.raw.sender }, chatId: 'chat:fake-group', addressed: true }]);
    assert.deepEqual(await db.collection('loop_names').find().toArray(), [{ name: 'Fake partner' }]);
    // read-only
    await assert.rejects(db.collection('loop_names').insertOne({ name: 'Fake other' }));
  });

  test('every migrate run checks the views and puts back one that was changed or dropped', async () => {
    assert.deepEqual((await migrate(db)).views, { checked: 3, fixed: 0 });
    await db.command({ collMod: 'listen_events', viewOn: 'events', pipeline: [{ $project: { raw: 1 } }] });
    await db.collection('loop_names').drop();
    assert.deepEqual((await migrate(db)).views, { checked: 3, fixed: 2 });
    for (const [name, { viewOn, pipeline }] of Object.entries(readViews.views)) {
      const [info] = await db.listCollections({ name }).toArray();
      assert.deepEqual([info.type, info.options.viewOn, info.options.pipeline], ['view', viewOn, pipeline], name);
    }
    assert.deepEqual(await assertViews(db), { checked: 3, fixed: 0 });
  });

  test('running it again changes nothing; a collection holding a view name stops it', async () => {
    const views = async () => (await db.listCollections({ type: 'view' }).toArray()).sort((a, b) => a.name.localeCompare(b.name));
    const before = await views();
    await readViews.up(db);
    assert.deepEqual(await views(), before);
    await db.collection('loop_names').drop();
    await db.createCollection('loop_names');
    await assert.rejects(readViews.up(db), /loop_names exists and is not a view/);
    await assert.rejects(assertViews(db), /loop_names exists and is not a view/);
    await db.collection('loop_names').drop();
    await readViews.up(db);
    assert.equal((await db.listCollections({ name: 'loop_names' }).toArray())[0].type, 'view');
  });

  test('ottis_listen: the two views and the policy, an insert on events; never the actions or events under the views', async (t) => {
    if (skips.listen) return t.skip(skips.listen);
    const d = users.listen.db(TEST_DB);
    assert.equal((await d.collection('listen_sent_actions').find({ chatId: 'chat:fake-group', sentKeys: { $in: ['3EB0BBBBBBBB0001'] } }).toArray()).length, 1);
    assert.ok(await d.collection('listen_events').findOne({ _id: { $in: [EVENT._id] }, chatId: 'chat:fake-group', addressed: true, 'raw.sender': EVENT.raw.sender }));
    assert.ok(await d.collection('rules').findOne({}));
    for (const name of ['ottistools_actions', 'events', 'ottistools_questions', 'ottistools_state', 'loop_names']) await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
    await assert.rejects(d.collection('listen_events').insertOne({ _id: 'x' }), unauthorized);
    await assert.rejects(d.collection('events').updateOne({ _id: EVENT._id }, { $set: { addressed: false } }), unauthorized);
  });

  test('ottis_loop: the names view only, never the persons under it', async (t) => {
    if (skips.loop) return t.skip(skips.loop);
    const d = users.loop.db(TEST_DB);
    assert.deepEqual(await d.collection('loop_names').find({}, { projection: { _id: 0, name: 1 } }).sort({ name: 1 }).toArray(), [{ name: 'Fake partner' }]);
    for (const name of ['persons', 'chats', 'listen_events', 'listen_sent_actions', 'events']) await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
  });
});
