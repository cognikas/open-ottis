// Integration (docs/phase-2b.md §14): migration 0007 on ottis_test (collections, validators, indexes, TTLs, Stop switch; idempotent), then the roles as the real users.
// A role suite skips, saying why, until its user exists with this init.js's role.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it. Fake data only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import tools from '../../db/migrations/0007-tools-collections.js';
import sessionIndexes from '../../db/migrations/0008-session-indexes.js';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const SKIP = !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)';
const ENV = new URL('../../.env', import.meta.url);
const DAY_MS = 24 * 60 * 60 * 1000;
const AT = new Date('2026-12-09T15:00:00.000Z');
const later = (days) => new Date(AT.getTime() + days * DAY_MS);
const HASH = 'ab'.repeat(32);

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

async function freshDb(client) {
  const db = client.db(TEST_DB);
  assert.equal(db.databaseName, 'ottis_test'); // before any write
  await db.dropDatabase();
  return db;
}

// Good documents, one builder per collection (n makes ids distinct).
const good = {
  event: (n, extra = {}) => ({
    _id: `evt:20261209-fakeevt${String(n).padStart(3, '0')}`,
    kind: 'wa-message',
    source: 'injector',
    at: AT,
    expiresAt: later(30),
    dedupeKey: `wa:chat:fake-family:3EB0AAAA${String(n).padStart(4, '0')}`,
    raw: { chat: 'fake-chat', sender: 'fake-sender', fromMe: false, body: 'fake text' },
    status: 'new',
    ...extra,
  }),
  action: (n, extra = {}) => ({ eventId: 'evt:20261209-fakeevt001', toolUseId: `toolu_fake${n}`, tool: 'send_message', status: 'sent', at: AT, chatId: 'chat:fake-family', textHash: HASH, sentKeys: ['3EB0BBBB0001'], ...extra }),
  question: (n, extra = {}) => ({ ref: 'KTRW', status: 'open', at: AT, eventId: 'evt:20261209-fakeevt001', sessionId: 'session:fake-builder', sentKeys: [`3EB0CCCC000${n}`], ...extra }),
  approval: (n, extra = {}) => ({ actionId: `fake-action-${n}`, status: 'pending', at: AT, ...extra }),
  inbox: (n, extra = {}) => ({ sessionId: 'session:fake-builder', kind: 'reply', at: AT, readAt: null, expiresAt: later(14), text: `fake reply ${n}`, ...extra }),
  pending: (n, extra = {}) => ({ _id: `pend:fake-${n}`, chatId: 'chat:fake-family', personId: 'person:fake-partner', eventId: 'evt:20261209-fakeevt001', summary: 'fake request', reasons: ['a fake reason, quoted'], status: 'open', at: AT, ...extra }),
  reminder: (n, extra = {}) => ({ _id: `rem:fake-${n}`, chatId: 'chat:fake-family', topic: `fake topic ${n}`, note: 'fake note', dueAt: later(2), status: 'scheduled', setUnder: { eventId: 'evt:20261209-fakeevt001', addressed: true }, expiresAt: later(9), ...extra }),
  media: (n, extra = {}) => ({ chatId: 'chat:fake-family', messageKey: `3EB0DDDD000${n}`, mime: 'image/png', size: 1024, sha256: HASH, at: AT, file: `fake-${n}.bin`, ...extra }),
  talk: (n, extra = {}) => ({ at: AT, userId: 'fake-user-1', text: `fake line ${n}`, ...extra }),
  audit: (n, extra = {}) => ({ at: AT, eventId: 'evt:20261209-fakeevt001', toolUseId: `toolu_fake${n}`, tool: 'send_message', caller: { tokenId: 'fake-token-1', kind: 'loop' }, actor: { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person' }, verdict: 'allow', ...extra }),
  slot: (extra = {}) => ({ _id: 'slot:ottis', holder: 'loop', callId: 'fake-call-1', until: later(0), ...extra }),
  rate: (n, extra = {}) => ({ _id: `fake-token-1:${n}`, at: AT, n: 1, ...extra }),
  presence: (n, extra = {}) => ({ _id: `fake-user-${n}`, at: AT, ...extra }),
};

const invalid = { code: 121 };
const duplicate = { code: 11000 };
const unauthorized = (e) => e?.code === 13;

describe('tools collections (ottis_test, migration 0007)', { skip: SKIP }, () => {
  let client;
  let db;
  let applied;

  before(async () => {
    client = connect('ottis_migrate', readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD']).OTTIS_MONGO_MIGRATE_PASSWORD);
    await client.connect();
    db = await freshDb(client);
    applied = (await migrate(db)).applied;
  });

  after(async () => {
    if (db) {
      assert.equal(db.databaseName, 'ottis_test');
      await db.dropDatabase();
    }
    await client?.close();
  });

  const snapshot = async () => {
    const out = {};
    for (const name of tools.collections) {
      const [info] = await db.listCollections({ name }).toArray();
      out[name] = { options: info.options, indexes: (await db.collection(name).indexes()).sort((a, b) => a.name.localeCompare(b.name)) };
    }
    return out;
  };

  test('0007 applies (then 0008, the session indexes, and 0009, the views), and creates every collection with its strict validator, its named indexes and TTLs', async () => {
    assert.deepEqual(applied.slice(-3), ['0007-tools-collections', '0008-session-indexes', '0009-read-views']);
    for (const name of tools.collections) {
      const [info] = await db.listCollections({ name }).toArray();
      assert.ok(info, name);
      assert.deepEqual(info.options.validator, { $jsonSchema: tools.validators[name] }, name);
      assert.equal(info.options.validationLevel, 'strict');
      assert.equal(info.options.validationAction, 'error');
      const stored = new Map((await db.collection(name).indexes()).map((i) => [i.name, i]));
      // 0008 adds its own (partial) indexes to some of them.
      const specs = [...tools.indexes[name], ...(sessionIndexes.indexes[name] ?? [])];
      assert.equal(stored.size, specs.length + 1, `${name}: _id and the listed ones`);
      for (const spec of specs) {
        const idx = stored.get(spec.name);
        assert.ok(idx, `${name}.${spec.name}`);
        assert.deepEqual(Object.entries(idx.key), Object.entries(spec.key), `${name}.${spec.name}`);
        assert.equal(idx.unique === true, spec.unique === true, `${name}.${spec.name}`);
        assert.equal(idx.expireAfterSeconds, spec.expireAfterSeconds, `${name}.${spec.name}`);
        assert.deepEqual(idx.partialFilterExpression, spec.partialFilterExpression, `${name}.${spec.name}`);
      }
    }
    assert.equal((await db.collection('events').indexes()).find((i) => i.name === 'expiresAt_ttl').expireAfterSeconds, 0);
    assert.equal((await db.collection('ottistools_audit').indexes()).find((i) => i.name === 'at_ttl_180d').expireAfterSeconds, 180 * 24 * 60 * 60);
    const state = await db.collection('ottistools_state').find().toArray();
    assert.equal(state.length, 1);
    assert.equal(state[0]._id, 'state');
    assert.equal(state[0].running, true);
    assert.ok(state[0].at instanceof Date);
  });

  test('running it again changes nothing, and never turns the Stop switch back on', async () => {
    const stateColl = db.collection('ottistools_state');
    await stateColl.updateOne({ _id: 'state' }, { $set: { running: false } });
    const once = await snapshot();
    await tools.up(db);
    assert.deepEqual(await snapshot(), once);
    assert.equal((await stateColl.findOne({ _id: 'state' })).running, false);
    assert.deepEqual((await migrate(db)).applied, []);
    await stateColl.updateOne({ _id: 'state' }, { $set: { running: true } });
  });

  test('events: a new and a fully worked event are accepted; the rest are refused', async () => {
    const events = db.collection('events');
    await events.insertOne(good.event(1));
    await events.insertOne(
      good.event(2, {
        chatId: 'chat:fake-family',
        actor: { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person' },
        addressed: true,
        view: { event_id: 'evt:20261209-fakeevt002' },
        links: { questionId: 'fake-question-1' },
        seen: { messages: ['3EB0AAAA0002'], chats: [{ ref: 'ref:abcdefabcdef', chat: 'fake' }] },
        counters: { modelCalls: 1, actions: 0, reads: 2, inputErrors: 0 },
        status: 'taken',
        lease: { by: 'loop', until: later(0) },
        outcome: { kind: 'acted', code: 'sent' },
        seal: { intake: 'ab'.repeat(32) },
      }),
    );
    await assert.rejects(events.insertOne(good.event(3, { dedupeKey: good.event(1).dedupeKey })), duplicate);
    for (const [label, doc] of [
      ['an id that is not evt:<date>-<10>', good.event(4, { _id: 'evt:2026-12-09-fake' })],
      ['an unknown kind', good.event(5, { kind: 'email' })],
      ['an unknown source', good.event(6, { source: 'model' })],
      ['an ISO string for at', good.event(7, { at: AT.toISOString() })],
      ['an ISO string for expiresAt (TTL would never fire)', good.event(8, { expiresAt: later(30).toISOString() })],
      ['no expiresAt', (({ expiresAt, ...rest }) => rest)(good.event(9))],
      ['no dedupeKey', (({ dedupeKey, ...rest }) => rest)(good.event(10))],
      ['an unknown status', good.event(11, { status: 'running' })],
      ['more than 200 seen messages', good.event(12, { seen: { messages: Array.from({ length: 201 }, (_, i) => `K${i}`) } })],
      ['a lease without until', good.event(13, { lease: { by: 'loop' } })],
      ['an unknown outcome', good.event(14, { outcome: { kind: 'maybe' } })],
      ['an unknown trust', good.event(15, { actor: { trust: 'owner' } })],
      ['a negative counter', good.event(16, { counters: { actions: -1 } })],
      ['a raw token in the dedupe key', good.event(17, { dedupeKey: `req:ottis_${'Q'.repeat(64)}:r1` })],
      ['a seal that is not a hex HMAC', good.event(18, { seal: { intake: 'not-a-seal' } })],
    ]) {
      await assert.rejects(events.insertOne(doc), invalid, label);
    }
    await events.deleteMany({});
  });

  test('actions, questions and approvals: one action per (event, tool use), one approval per action; ids, dates and hashes pinned', async () => {
    const actions = db.collection('ottistools_actions');
    await actions.insertOne(good.action(1));
    await actions.insertOne(good.action(2, { status: 'held', heldUntil: later(1) }));
    await assert.rejects(actions.insertOne(good.action(1, { status: 'failed' })), duplicate);
    await assert.rejects(actions.insertOne((({ toolUseId, ...rest }) => rest)(good.action(3))), invalid);
    await assert.rejects(actions.insertOne(good.action(4, { at: AT.toISOString() })), invalid);
    await assert.rejects(actions.insertOne(good.action(5, { textHash: 'not-a-hash' })), invalid);
    await assert.rejects(actions.insertOne(good.action(6, { heldUntil: '2026-12-10T13:00:00.000Z' })), invalid);
    await assert.rejects(actions.insertOne(good.action(7, { eventId: 'event-7' })), invalid);

    const questions = db.collection('ottistools_questions');
    await questions.insertOne(good.question(1));
    await assert.rejects(questions.insertOne(good.question(2, { ref: 'ktrw' })), invalid);
    await assert.rejects(questions.insertOne(good.question(3, { ref: 'KTRWX' })), invalid);
    await assert.rejects(questions.insertOne(good.question(4, { sessionId: 'fake-builder' })), invalid);
    await assert.rejects(questions.insertOne((({ status, ...rest }) => rest)(good.question(5))), invalid);

    const approvals = db.collection('ottistools_approvals');
    await approvals.insertOne(good.approval(1));
    await assert.rejects(approvals.insertOne(good.approval(1, { status: 'approved' })), duplicate);
    await assert.rejects(approvals.insertOne((({ actionId, ...rest }) => rest)(good.approval(2))), invalid);
    await assert.rejects(approvals.insertOne(good.approval(3, { at: null })), invalid);
    await assert.rejects(approvals.insertOne(good.approval(4, { actionId: 4 })), invalid, 'an actionId that is not a string');
    await assert.rejects(approvals.insertOne(good.approval(5, { actionId: '' })), invalid);
    await Promise.all([actions, questions, approvals].map((c) => c.deleteMany({})));
  });

  test('inbox, pending and reminders: every item carries its expiry; an open pending item never expires, a closed one must', async () => {
    const inbox = db.collection('ottistools_inbox');
    await inbox.insertOne(good.inbox(1));
    await inbox.insertOne(good.inbox(2, { readAt: AT, expiresAt: later(7) }));
    await assert.rejects(inbox.insertOne((({ expiresAt, ...rest }) => rest)(good.inbox(3))), invalid);
    await assert.rejects(inbox.insertOne(good.inbox(4, { sessionId: 'session:Fake' })), invalid);
    await assert.rejects(inbox.insertOne(good.inbox(5, { readAt: 'yes' })), invalid);

    const pending = db.collection('ottistools_pending');
    await pending.insertOne(good.pending(1));
    await pending.insertOne(good.pending(2, { status: 'closed', closedAt: AT, closedBecause: 'fake done', closedBy: 'carlos', expiresAt: later(90) }));
    await assert.rejects(pending.insertOne(good.pending(3, { status: 'closed', closedAt: AT })), invalid);
    await assert.rejects(pending.insertOne(good.pending(4, { expiresAt: later(90) })), invalid);
    await assert.rejects(pending.insertOne(good.pending(5, { status: 'done' })), invalid);
    await assert.rejects(pending.insertOne(good.pending(6, { summary: 'x'.repeat(301) })), invalid);
    await assert.rejects(pending.insertOne(good.pending(7, { reasons: ['y'.repeat(501)] })), invalid);
    await assert.rejects(pending.insertOne(good.pending(8, { _id: 'pending:fake-8' })), invalid);
    // Ids are open but safe: letters, digits, _ and -, 1 to 64 after the prefix.
    await pending.insertOne(good.pending(10, { _id: 'pend:20261209_Fake-A' }));
    for (const id of ['pend:', 'pend:fake:10', 'pend:fake 10', `pend:${'p'.repeat(65)}`]) await assert.rejects(pending.insertOne(good.pending(11, { _id: id })), invalid, id);
    await assert.rejects(pending.insertOne(good.pending(9, { personId: 'fake-partner' })), invalid);
    // Closing an open item without its expiry is refused too.
    await assert.rejects(pending.updateOne({ _id: 'pend:fake-1' }, { $set: { status: 'closed', closedAt: AT } }), invalid);

    const reminders = db.collection('ottistools_reminders');
    await reminders.insertOne(good.reminder(1, { topic: 'fake call' }));
    await assert.rejects(reminders.insertOne(good.reminder(2, { topic: 'fake call' })), duplicate);
    await reminders.insertOne(good.reminder(3, { topic: 'fake call', status: 'fired', firedEventId: 'evt:20261211-fakeevt003' }));
    await reminders.insertOne(good.reminder(4, { topic: 'fake call', chatId: 'chat:fake-team' }));
    await assert.rejects(reminders.insertOne((({ expiresAt, ...rest }) => rest)(good.reminder(5))), invalid);
    await assert.rejects(reminders.insertOne(good.reminder(6, { status: 'snoozed' })), invalid);
    await assert.rejects(reminders.insertOne(good.reminder(7, { setUnder: { eventId: 'evt:20261209-fakeevt001' } })), invalid);
    await assert.rejects(reminders.insertOne(good.reminder(8, { topic: 't'.repeat(61) })), invalid);
    await assert.rejects(reminders.insertOne(good.reminder(9, { dueAt: '2026-12-11T13:00:00.000Z' })), invalid);
    await reminders.insertOne(good.reminder(10, { _id: 'rem:20261209_Fake-B' }));
    for (const id of ['rem:', 'rem:fake:10', 'rem:fake/10', `rem:${'r'.repeat(65)}`]) await assert.rejects(reminders.insertOne(good.reminder(11, { _id: id })), invalid, id);
    await Promise.all([inbox, pending, reminders].map((c) => c.deleteMany({})));
  });

  test('media, talk, audit, the Stop switch, the box state, rate limits and presence', async () => {
    const media = db.collection('ottistools_media');
    await media.insertOne(good.media(1));
    await assert.rejects(media.insertOne(good.media(1, { file: 'fake-other.bin' })), duplicate);
    await assert.rejects(media.insertOne(good.media(2, { sha256: 'abc' })), invalid);
    await assert.rejects(media.insertOne(good.media(3, { size: -1 })), invalid);
    await assert.rejects(media.insertOne((({ mime, ...rest }) => rest)(good.media(4))), invalid);

    const talk = db.collection('ottistools_talk');
    await talk.insertOne(good.talk(1));
    await assert.rejects(talk.insertOne(good.talk(2, { at: undefined })), invalid);
    await assert.rejects(talk.insertOne(good.talk(5, { userId: undefined })), invalid, 'a line without its panel user');
    await assert.rejects(talk.insertOne(good.talk(6, { userId: '' })), invalid);
    await talk.insertOne(good.talk(3, { text: 't'.repeat(4000) }));
    await assert.rejects(talk.insertOne(good.talk(4, { text: 't'.repeat(4001) })), invalid);

    // The audit backstop: top-level text fields are refused (ajv in the service is the guard).
    const audit = db.collection('ottistools_audit');
    await audit.insertOne(good.audit(1));
    await audit.insertOne({ _id: 'use:fake-token-1:2026-12-09T15:00', at: AT, caller: { tokenId: 'fake-token-1', kind: 'session' } });
    for (const field of ['text', 'body', 'caption', 'quoted']) await assert.rejects(audit.insertOne(good.audit(2, { [field]: 'fake message text' })), invalid, field);
    await assert.rejects(audit.insertOne(good.audit(3, { at: AT.toISOString() })), invalid);
    await assert.rejects(audit.insertOne(good.audit(4, { actor: { trust: 'admin' } })), invalid);

    const state = db.collection('ottistools_state');
    await assert.rejects(state.insertOne({ _id: 'other', running: true }), invalid);
    await assert.rejects(state.updateOne({ _id: 'state' }, { $set: { running: 'yes' } }), invalid);
    await assert.rejects(state.updateOne({ _id: 'state' }, { $unset: { running: '' } }), invalid);
    await assert.rejects(state.updateOne({ _id: 'state' }, { $set: { liveSendsApprovedAt: '2026-12-09' } }), invalid);

    const box = db.collection('box_state');
    await box.insertOne(good.slot());
    await box.insertOne({ _id: 'health', failures: 0 });
    await box.updateOne({ _id: 'slot:ottis' }, { $set: { holder: null, callId: null, until: null } });
    await assert.rejects(box.insertOne({ holder: 'loop' }), invalid, 'an ObjectId _id');
    await assert.rejects(box.updateOne({ _id: 'slot:ottis' }, { $set: { until: 'soon' } }), invalid);

    const rate = db.collection('ottistools_ratelimit');
    await rate.insertOne(good.rate(1));
    await assert.rejects(rate.insertOne(good.rate(2, { at: undefined })), invalid);

    const presence = db.collection('ottismanager_presence');
    await presence.insertOne(good.presence(1));
    await assert.rejects(presence.insertOne(good.presence(2, { at: AT.toISOString() })), invalid);
    await Promise.all([media, talk, audit, box, rate, presence].map((c) => c.deleteMany({})));
  });
});

/** The roles (infra/mongo/init.js), checked as the real users once mongo-init has run with this init.js; each test skips otherwise. */
describe('tools roles (ottis_test, as ottis_tools, ottis_loop and ottis_panel)', { skip: SKIP }, () => {
  let admin;
  let db;
  const users = {};
  const skips = {};

  /** Signs in and probes a privilege this init.js added; a reason to skip otherwise. */
  async function signIn(key, username, password, envName, probe) {
    if (!password || password.length < 16) {
      skips[key] = `${envName} is not in .env (and mongo-init has not created ${username})`;
      return;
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

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_TOOLS_PASSWORD', 'OTTIS_MONGO_LOOP_PASSWORD', 'OTTIS_MONGO_PANEL_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    db = await freshDb(admin);
    await migrate(db);
    await db.collection('events').insertOne(good.event(1));
    await db.collection('ottistools_actions').insertOne(good.action(1));
    await db.collection('ottistools_audit').insertOne({ _id: 'audit-fake-1', ...good.audit(1) });
    await db.collection('ottistools_approvals').insertOne(good.approval(1));
    await db.collection('ottistools_talk').insertOne({ _id: 'talk-fake-1', ...good.talk(1) });
    await db.collection('ottismanager_presence').insertOne(good.presence(1));
    await db.collection('box_state').insertOne(good.slot());
    await signIn('tools', 'ottis_tools', env.OTTIS_MONGO_TOOLS_PASSWORD, 'OTTIS_MONGO_TOOLS_PASSWORD', (d) => d.collection('ottistools_state').findOne({}));
    await signIn('loop', 'ottis_loop', env.OTTIS_MONGO_LOOP_PASSWORD, 'OTTIS_MONGO_LOOP_PASSWORD', (d) => d.collection('box_state').findOne({}));
    await signIn('panel', 'ottis_panel', env.OTTIS_MONGO_PANEL_PASSWORD, 'OTTIS_MONGO_PANEL_PASSWORD', (d) => d.collection('ottistools_talk').findOne({}));
  });

  after(async () => {
    await admin?.db(TEST_DB).dropDatabase();
    await Promise.all([admin?.close(), ...Object.values(users).map((c) => c.close())]);
  });

  test('ottis_tools: reads, inserts and updates the events, the box state and its own collections; never removes; the audit append-only; the Stop switch read-only', async (t) => {
    if (skips.tools) return t.skip(skips.tools);
    const d = users.tools.db(TEST_DB);
    const events = d.collection('events');
    await events.insertOne(good.event(2));
    assert.equal((await events.updateOne({ _id: good.event(2)._id }, { $set: { status: 'queued' } })).modifiedCount, 1);
    assert.ok(await events.findOne({ _id: good.event(1)._id }));
    // Intake may watch the events.
    const stream = events.watch();
    await stream.tryNext();
    await stream.close();
    await d.collection('ottistools_actions').insertOne(good.action(2));
    assert.equal((await d.collection('ottistools_actions').updateOne({ toolUseId: 'toolu_fake2' }, { $set: { status: 'failed' } })).modifiedCount, 1);
    await d.collection('box_state').updateOne({ _id: 'health' }, { $set: { failures: 1 } }, { upsert: true });
    // No remove anywhere.
    for (const name of [...tools.collections, 'rules', 'policy_meta', 'ottismanager_alerts']) {
      await assert.rejects(d.collection(name).deleteMany({}), unauthorized, name);
    }
    await assert.rejects(d.collection('events').findOneAndDelete({ _id: good.event(1)._id }), unauthorized);
    // The audit: insert only, not even read back.
    await d.collection('ottistools_audit').insertOne(good.audit(2));
    await assert.rejects(d.collection('ottistools_audit').findOne({}), unauthorized);
    await assert.rejects(d.collection('ottistools_audit').updateOne({ _id: 'audit-fake-1' }, { $set: { verdict: 'deny' } }), unauthorized);
    await assert.rejects(d.collection('ottistools_audit').replaceOne({ _id: 'audit-fake-1' }, { at: AT }), unauthorized);
    // The Stop switch: read only.
    assert.equal((await d.collection('ottistools_state').findOne({ _id: 'state' })).running, true);
    await assert.rejects(d.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: false } }), unauthorized);
    await assert.rejects(d.collection('ottistools_state').insertOne({ _id: 'state2', running: true }), unauthorized);
    // The policy, its version, the API keys and users: read only; not the accounts, sessions or 2FA.
    assert.ok(await d.collection('rules').findOne({}));
    assert.ok(await d.collection('policy_meta').findOne({ _id: 'version' }));
    await assert.rejects(d.collection('rules').updateOne({}, { $set: { priority: 1 } }), unauthorized);
    await assert.rejects(d.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } }), unauthorized);
    await d.collection('betterauth_apikey').findOne({});
    await d.collection('betterauth_user').findOne({});
    for (const name of ['betterauth_account', 'betterauth_session', 'betterauth_two_factor', 'ottismanager_audit', 'policy_applied']) {
      await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
    }
    // Alerts: raise only. Presence: read only.
    await d.collection('ottismanager_alerts').insertOne({ at: new Date(), type: 'tools.no-event', severity: 'warning', ids: {} });
    await assert.rejects(d.collection('ottismanager_alerts').findOne({}), unauthorized);
    assert.ok(await d.collection('ottismanager_presence').findOne({}));
    await assert.rejects(d.collection('ottismanager_presence').insertOne(good.presence(2)), unauthorized);
    // No index, validator or drop.
    await assert.rejects(d.collection('events').createIndex({ raw: 1 }), unauthorized);
    await assert.rejects(d.command({ collMod: 'ottistools_audit', validator: {} }), unauthorized);
    await assert.rejects(d.collection('ottistools_audit').drop(), unauthorized);
    await assert.rejects(d.dropDatabase(), unauthorized);
  });

  test('ottis_loop: shares the box state; no access to the events, nothing else', async (t) => {
    if (skips.loop) return t.skip(skips.loop);
    const d = users.loop.db(TEST_DB);
    // It cannot read, take, rewrite, add or remove an event: that goes through the tools' endpoints.
    const events = d.collection('events');
    await assert.rejects(events.findOne({}), unauthorized);
    await assert.rejects(events.updateOne({ _id: good.event(1)._id }, { $set: { 'raw.sender': 'fake-carlos' } }), unauthorized);
    await assert.rejects(events.updateOne({ _id: good.event(1)._id }, { $set: { expiresAt: new Date(0) } }), unauthorized);
    await assert.rejects(events.insertOne(good.event(3)), unauthorized);
    await assert.rejects(events.deleteOne({ _id: good.event(1)._id }), unauthorized);
    const slot = await d.collection('box_state').findOneAndUpdate({ _id: 'slot:ottis' }, { $set: { holder: 'loop', callId: 'fake-call-2', until: later(0) } }, { upsert: true, returnDocument: 'after' });
    assert.equal(slot.callId, 'fake-call-2');
    await d.collection('box_state').updateOne({ _id: 'health' }, { $set: { failures: 0 } }, { upsert: true });
    await assert.rejects(d.collection('box_state').deleteOne({ _id: 'slot:ottis' }), unauthorized);
    for (const name of ['ottistools_actions', 'ottistools_audit', 'ottistools_state', 'rules', 'betterauth_apikey', 'ottismanager_alerts']) {
      await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
    }
    await assert.rejects(d.collection('ottistools_audit').insertOne(good.audit(3)), unauthorized);
  });

  test("ottis_panel's additions: talk lines, approvals, the Stop switch, the tools' audit, presence; no access to the events", async (t) => {
    if (skips.panel) return t.skip(skips.panel);
    const d = users.panel.db(TEST_DB);
    // A talk line: the panel writes the line; the tools make its event (section 7).
    await d.collection('ottistools_talk').insertOne(good.talk(2));
    assert.ok(await d.collection('ottistools_talk').findOne({ text: 'fake line 2' }));
    await assert.rejects(d.collection('events').insertOne(good.event(4, { kind: 'carlos-session', source: 'panel', dedupeKey: 'talk:fake-2', raw: { text: 'fake line 2' } })), unauthorized);
    await assert.rejects(d.collection('events').findOne({}), unauthorized);
    await assert.rejects(d.collection('events').updateOne({ _id: good.event(1)._id }, { $set: { status: 'queued' } }), unauthorized);
    await assert.rejects(d.collection('ottistools_talk').updateOne({ _id: 'talk-fake-1' }, { $set: { text: 'changed' } }), unauthorized);
    await assert.rejects(d.collection('ottistools_talk').deleteOne({ _id: 'talk-fake-1' }), unauthorized);
    // Approvals: decided, never created or removed.
    assert.equal((await d.collection('ottistools_approvals').updateOne({ actionId: 'fake-action-1' }, { $set: { status: 'rejected' } })).modifiedCount, 1);
    await assert.rejects(d.collection('ottistools_approvals').insertOne(good.approval(2)), unauthorized);
    await assert.rejects(d.collection('ottistools_approvals').deleteOne({ actionId: 'fake-action-1' }), unauthorized);
    // The Stop switch: set, never created or removed.
    assert.equal((await d.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: false, at: new Date() } })).modifiedCount, 1);
    await d.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } });
    await assert.rejects(d.collection('ottistools_state').insertOne({ _id: 'state2', running: true }), unauthorized);
    await assert.rejects(d.collection('ottistools_state').deleteOne({ _id: 'state' }), unauthorized);
    // The tools' audit: read only.
    assert.ok(await d.collection('ottistools_audit').findOne({ _id: 'audit-fake-1' }));
    await assert.rejects(d.collection('ottistools_audit').insertOne(good.audit(4)), unauthorized);
    // Presence: the default document rights.
    await d.collection('ottismanager_presence').updateOne({ _id: 'fake-user-2' }, { $set: { at: new Date() } }, { upsert: true });
    assert.equal((await d.collection('ottismanager_presence').deleteOne({ _id: 'fake-user-2' })).deletedCount, 1);
    // Nothing on the tools' other collections.
    for (const name of ['ottistools_actions', 'ottistools_inbox', 'ottistools_questions', 'box_state']) {
      await assert.rejects(d.collection(name).findOne({}), unauthorized, name);
    }
  });
});
