// The listener process (harness/listener/main.js) and its reads (reads.js), offline: a fake database that grants only
// what ottisListen grants (infra/mongo/init.js), a fake socket.io, temp key and password files. Fake chats, ids and numbers only.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COLLECTIONS } from '../../db/collections.js';
import { ListenConfigError, main, readConfig, runListener } from '../../harness/listener/main.js';
import { createReads, FOLLOW_UP_ACTIONS, MAX_REMEMBERED, PolicyUnavailableError, STALE_EVERY } from '../../harness/listener/reads.js';
import { freshKey, policyDocs, waMsg, WA } from '../tools/events-helpers.js';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const secs = (d) => Math.floor(d.getTime() / 1000);
const at = (ms) => new Date(NOW.getTime() + ms);
const frame = (data) => ({ type: 'event', payload: { event: 'message.received', data } });
const tick = () => new Promise((r) => setImmediate(r));
const until = async (f) => { for (let i = 0; i < 500 && !f(); i++) await tick(); assert.ok(f(), 'condition not reached'); };

const KEY = 'FAKE-OPENWA-KEY-abcdefgh';
const KEY2 = 'FAKE-OPENWA-KEY-ijklmnop';
const PASSWORD = 'fake-listen-password-abcdefgh';
const dir = mkdtempSync(join(tmpdir(), 'ottis-listen-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const file = (name, text) => { const p = join(dir, name); writeFileSync(p, text); return p; };
const KEY_FILE = file('key', `${KEY}\n`);
const PASSWORD_FILE = file('password', `${PASSWORD}\n`);
const ENV = Object.freeze({
  OTTIS_LISTEN_OPENWA_URL: 'http://openwa.fake:2785/',
  OTTIS_LISTEN_OPENWA_KEY_FILE: KEY_FILE,
  OTTIS_LISTEN_MONGO_URL: 'mongodb://mongo.fake:27017/?directConnection=true',
  OTTIS_LISTEN_MONGO_PASSWORD_FILE: PASSWORD_FILE,
});

// --- a fake database: only ottisListen's grant ---------------------------------------------------

const ACTIONS = 'ottistools_actions';
const FINDABLE = new Set([...Object.keys(COLLECTIONS), ACTIONS]);
const denied = () => Object.assign(new Error('not authorized'), { name: 'MongoServerError', code: 13 });

function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = doc[k];
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return v === cond;
    return Object.entries(cond).every(([op, x]) => {
      if (op === '$in') return (Array.isArray(v) ? v : [v]).some((e) => x.includes(e));
      if (op === '$gte') return v >= x;
      if (op === '$lte') return v <= x;
      throw new Error(`fake db: no ${op}`);
    });
  });
}

function cursor(rows) {
  let out = rows;
  const c = {
    sort(spec) {
      const [[k, dir]] = Object.entries(spec);
      out = [...out].sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0));
      return c;
    },
    limit(n) { out = out.slice(0, n); return c; },
    toArray: async () => structuredClone(out),
  };
  return c;
}

function fakeDb() {
  const data = { ...policyDocs(), [ACTIONS]: [] };
  const events = [];
  const calls = [];
  const db = {
    actions: data[ACTIONS],
    events,
    calls,
    collection(name) {
      return {
        find(filter = {}) {
          calls.push(`find ${name}`);
          if (!FINDABLE.has(name)) throw denied();
          return cursor((data[name] ?? []).filter((d) => matches(d, filter)));
        },
        async insertOne(doc) {
          calls.push(`insert ${name}`);
          if (name !== 'events') throw denied();
          if (events.some((d) => d.dedupeKey === doc.dedupeKey)) throw Object.assign(new Error('duplicate key'), { code: 11000 });
          events.push(doc);
          return { acknowledged: true };
        },
      };
    },
  };
  return db;
}

async function* of(...items) { yield* items; }
const good = (over) => waMsg({ chat: WA.group, ts: secs(NOW) - 5, ...over });
const sent = (eventId, sentAt, keys = [freshKey()]) => ({ eventId, toolUseId: `toolu_${freshKey()}`, tool: 'send_message', status: 'sent', at: sentAt, chatId: 'chat:fake-group', sentKeys: keys, sentAt });

// --- config -------------------------------------------------------------------------------------

test('readConfig: defaults, and errors name the variable only', () => {
  assert.deepEqual(readConfig(ENV), {
    openwaUrl: 'http://openwa.fake:2785',
    session: 'ottis',
    keyFile: KEY_FILE,
    mongoUrl: ENV.OTTIS_LISTEN_MONGO_URL,
    passwordFile: PASSWORD_FILE,
    db: 'ottis',
  });
  assert.equal(readConfig({ ...ENV, OTTIS_LISTEN_DB: 'ottis_test', OTTIS_LISTEN_OPENWA_SESSION: 'fake-session' }).db, 'ottis_test');
  const refused = (over, name, secret) => assert.throws(() => readConfig({ ...ENV, ...over }), (e) => e instanceof ListenConfigError && e.message.includes(name) && (!secret || !e.message.includes(secret)));
  for (const k of Object.keys(ENV)) refused({ [k]: '' }, k);
  refused({ OTTIS_LISTEN_OPENWA_URL: 'http://u:pw-secret@openwa.fake:2785' }, 'OTTIS_LISTEN_OPENWA_URL', 'pw-secret');
  refused({ OTTIS_LISTEN_OPENWA_URL: 'http://openwa.fake:2785/socket.io' }, 'OTTIS_LISTEN_OPENWA_URL');
  refused({ OTTIS_LISTEN_OPENWA_URL: 'ftp://openwa.fake' }, 'OTTIS_LISTEN_OPENWA_URL');
  refused({ OTTIS_LISTEN_MONGO_URL: 'mongodb://u:pw-secret@mongo.fake:27017/' }, 'OTTIS_LISTEN_MONGO_URL', 'pw-secret');
  refused({ OTTIS_LISTEN_MONGO_URL: 'mongodb+srv://mongo.fake/' }, 'OTTIS_LISTEN_MONGO_URL');
  // options that change authentication or the TLS checks, a path, an empty or odd value: refused
  for (const url of [
    'mongodb://mongo.fake:27017/?authMechanism=PLAIN',
    'mongodb://mongo.fake:27017/?directConnection=true&tlsInsecure=true',
    'mongodb://mongo.fake:27017/?tlsAllowInvalidCertificates=true',
    'mongodb://mongo.fake:27017/?authSource=other',
    'mongodb://mongo.fake:27017/ottis',
    'mongodb://mongo.fake:27017/?appName=',
    'mongodb://mongo.fake:27017/?appName=a%20b',
    'mongodb://mongo.fake:27017/?directConnection',
  ]) refused({ OTTIS_LISTEN_MONGO_URL: url }, 'OTTIS_LISTEN_MONGO_URL');
  for (const url of ['mongodb://mongo.fake:27017', 'mongodb://mongo.fake:27017/?', 'mongodb://a.fake:1,b.fake:2/?replicaSet=rs0&appName=ottis-listen&serverSelectionTimeoutMS=5000']) {
    assert.equal(readConfig({ ...ENV, OTTIS_LISTEN_MONGO_URL: url }).mongoUrl, url);
  }
  refused({ OTTIS_LISTEN_DB: 'admin' }, 'OTTIS_LISTEN_DB');
  refused({ OTTIS_LISTEN_OPENWA_SESSION: 'bad session!' }, 'OTTIS_LISTEN_OPENWA_SESSION');
});

test('main: a config error is refused before any connection, naming no value', async () => {
  const cases = [
    [{ OTTIS_LISTEN_MONGO_URL: 'mongodb://u:pw-secret@mongo.fake:27017/' }, /OTTIS_LISTEN_MONGO_URL/],
    [{ OTTIS_LISTEN_OPENWA_KEY_FILE: join(dir, 'missing') }, /OTTIS_LISTEN_OPENWA_KEY_FILE cannot be read/],
    [{ OTTIS_LISTEN_OPENWA_KEY_FILE: file('short-key', 'short') }, /OTTIS_LISTEN_OPENWA_KEY_FILE does not hold an API key/],
    [{ OTTIS_LISTEN_MONGO_PASSWORD_FILE: file('blank', '\n') }, /OTTIS_LISTEN_MONGO_PASSWORD_FILE is empty/],
    [{ OTTIS_LISTEN_DB: 'ottis_live' }, /OTTIS_LISTEN_DB/],
  ];
  for (const [over, message] of cases) {
    let connected = false;
    await assert.rejects(main({ env: { ...ENV, ...over }, log: () => {}, connect: async () => { connected = true; } }), (e) => e instanceof ListenConfigError && message.test(e.message) && !e.message.includes('pw-secret'));
    assert.equal(connected, false);
  }
});

// --- the process, wired with fakes --------------------------------------------------------------

function fakeIo() {
  const sockets = [];
  const io = (url, opts) => {
    const s = new EventEmitter();
    s.url = url; s.opts = opts; s.sent = []; s.closed = false;
    s.server = s.emit.bind(s);
    s.emit = (name, msg) => { s.sent.push([name, msg]); return true; };
    s.close = () => { s.closed = true; };
    sockets.push(s);
    return s;
  };
  return { io, sockets };
}

test('main: a frame in, one insert from the listener; the key read per connect; exit 0 on the stop signal', async () => {
  const db = fakeDb();
  const { io, sockets } = fakeIo();
  const lines = [];
  const ac = new AbortController();
  let connectedWith = null;
  let closed = 0;
  const msg = good({ body: 'Ottis, can you check the fake invoice?' });
  const run = main({
    env: { ...ENV, OTTIS_LISTEN_DB: 'ottis_test' },
    signal: ac.signal,
    log: (l) => lines.push(l),
    now: () => NOW,
    io,
    connect: async (c) => { connectedWith = c; return { db, close: () => { closed += 1; } }; },
  });
  await until(() => sockets.length === 1);
  assert.deepEqual(connectedWith, { url: ENV.OTTIS_LISTEN_MONGO_URL, username: 'ottis_listen', password: PASSWORD, db: 'ottis_test' });
  assert.equal(sockets[0].url, 'http://openwa.fake:2785/events');
  assert.equal(sockets[0].opts.auth.apiKey, KEY);
  sockets[0].server('connect');
  assert.equal(sockets[0].sent[0][1].sessionId, 'ottis');
  sockets[0].server('message', { type: 'subscribed' });
  sockets[0].server('message', frame(msg));
  await until(() => db.events.length === 1);
  const doc = db.events[0];
  assert.equal(doc.source, 'listener');
  assert.equal(doc.kind, 'wa-message');
  assert.equal(doc.status, 'new');
  assert.equal(doc.raw.chat, WA.group);
  ac.abort();
  assert.equal(await run, 0);
  assert.equal(closed, 1);
  assert.ok(sockets[0].closed);
  const stopped = lines.find((l) => l.ev === 'listener-stopped');
  assert.deepEqual([stopped.bySignal, stopped.counters.inserted, stopped.counters.errors], [true, 1, 0]);
  const text = JSON.stringify(lines);
  for (const secret of [KEY, PASSWORD, 'openwa.fake', 'mongo.fake', msg.body]) assert.ok(!text.includes(secret), secret);
});

test('main: the database connection closes when the run fails', async () => {
  let closed = 0;
  const broken = { collection: () => { throw new TypeError('boom'); } };
  await assert.rejects(main({ env: ENV, log: () => {}, io: fakeIo().io, connect: async () => ({ db: broken, close: () => { closed += 1; } }) }), TypeError);
  assert.equal(closed, 1);
});

test('main: a key that cannot be read after start is a failed connect, then a retry with the new key', async () => {
  const keyFile = file('key-rotated', KEY);
  const { io, sockets } = fakeIo();
  const lines = [];
  const ac = new AbortController();
  const run = main({
    env: { ...ENV, OTTIS_LISTEN_OPENWA_KEY_FILE: keyFile },
    signal: ac.signal,
    log: (l) => lines.push(l),
    now: () => NOW,
    io,
    transport: { sleep: () => tick() },
    connect: async () => ({ db: fakeDb(), close: () => {} }),
  });
  await until(() => sockets.length === 1);
  sockets[0].server('connect');
  sockets[0].server('message', { type: 'subscribed' });
  writeFileSync(keyFile, 'tiny-key-xyz');
  sockets[0].server('disconnect', 'transport close');
  await until(() => lines.some((l) => l.ev === 'connect-failed' && l.reason === 'setup'));
  assert.equal(sockets.length, 1, 'no socket is opened without a usable key');
  writeFileSync(keyFile, KEY2);
  await until(() => sockets.length === 2);
  assert.equal(sockets[1].opts.auth.apiKey, KEY2);
  ac.abort();
  assert.equal(await run, 0);
  const text = JSON.stringify(lines);
  for (const secret of [KEY, KEY2, 'tiny-key-xyz', keyFile]) assert.ok(!text.includes(secret), 'no key or path');
});

test('main: a stop during a slow insert lets the insert finish, then exits 0', async () => {
  const db = fakeDb();
  let release = null;
  const slow = {
    collection: (name) => (name === 'events'
      ? { insertOne: (doc) => new Promise((r) => { release = () => { db.events.push(doc); r({ acknowledged: true }); }; }) }
      : db.collection(name)),
  };
  const { io, sockets } = fakeIo();
  const lines = [];
  const ac = new AbortController();
  const run = main({ env: ENV, signal: ac.signal, log: (l) => lines.push(l), now: () => NOW, io, connect: async () => ({ db: slow, close: () => {} }) });
  await until(() => sockets.length === 1);
  sockets[0].server('connect');
  sockets[0].server('message', frame(good()));
  await until(() => release !== null);
  ac.abort();
  await tick();
  assert.equal(db.events.length, 0, 'the insert is still out');
  release();
  assert.equal(await run, 0);
  assert.equal(db.events.length, 1);
  const { counters } = lines.find((l) => l.ev === 'listener-stopped');
  assert.deepEqual([counters.inserted, counters.errors], [1, 0]);
});

test('runListener: frames that end without the stop signal exit 1', async () => {
  const lines = [];
  assert.equal(await runListener({ db: fakeDb(), frames: of(), log: (l) => lines.push(l), now: () => NOW }), 1);
  assert.equal(lines.at(-1).bySignal, false);
  const ac = new AbortController();
  ac.abort();
  assert.equal(await runListener({ db: fakeDb(), frames: of(), signal: ac.signal, log: () => {}, now: () => NOW }), 0);
});

test('a first policy load that fails: the frame is an error, the next waits for the refresh; nothing crashes or leaks', async () => {
  const db = fakeDb();
  let reads = 0;
  const broken = {
    collection: (name) => (name === 'rules'
      ? { find: () => { reads += 1; throw Object.assign(new Error(`fake failure quoting ${WA.group}`), { code: 'Unauthorized' }); } }
      : db.collection(name)),
  };
  const lines = [];
  const msg = good();
  const code = await runListener({ db: broken, frames: of(frame(msg), frame(good())), log: (l) => lines.push(l), now: () => NOW });
  assert.equal(code, 1);
  assert.equal(reads, 1, 'one read until the refresh');
  const { counters } = lines.find((l) => l.ev === 'listener-stopped');
  assert.deepEqual([counters.errors, counters.inserted], [2, 0]);
  assert.deepEqual(lines.filter((l) => l.ev === 'policy-load-failed'), [{ ev: 'policy-load-failed', name: 'Error' }]);
  assert.deepEqual(lines.filter((l) => l.ev === 'error').map((l) => [l.name, l.code]), [['Error', 'Unauthorized'], [new PolicyUnavailableError().name, null]]);
  const text = JSON.stringify(lines);
  assert.ok(!text.includes(msg.body) && !text.includes('fake failure') && !/[0-9]{7}/.test(text));
});

test('a failed insert (not a duplicate) is an error with its code only: the frame is lost, the next one goes on', async () => {
  const db = fakeDb();
  const failures = [
    Object.assign(new Error(`write failed for ${WA.partner}: Ottis, the fake text`), { name: 'MongoServerError', code: 121 }),
    Object.assign(new Error('fake'), { name: 'Mongo Error 120363000000000001', code: 'Write error at 000000000000011@lid' }),
  ];
  const flaky = {
    collection: (name) => (name === 'events'
      ? { insertOne: async (doc) => { const e = failures.shift(); if (e) throw e; return db.collection('events').insertOne(doc); } }
      : db.collection(name)),
  };
  const lines = [];
  const msgs = [good({ body: 'Ottis, first fake text' }), good({ body: 'Ottis, second fake text' }), good({ body: 'Ottis, third fake text' })];
  await runListener({ db: flaky, frames: of(...msgs.map(frame)), log: (l) => lines.push(l), now: () => NOW });
  assert.deepEqual(lines.filter((l) => l.ev === 'insert-failed'), [{ ev: 'insert-failed', code: 121 }, { ev: 'insert-failed', code: 'other' }]);
  const { counters } = lines.find((l) => l.ev === 'listener-stopped');
  assert.deepEqual([counters.errors, counters.inserted], [2, 1]);
  assert.equal(db.events.length, 1);
  const text = JSON.stringify(lines);
  for (const m of msgs) assert.ok(!text.includes(m.body));
  assert.ok(!text.includes('fake text') && !text.includes('000000000000011'));
});

test('an error with an odd name or code is logged as other', async () => {
  const lines = [];
  const frames = of(frame(good()), frame(good()));
  const odd = [Object.assign(new Error('x'), { name: `TypeError ${WA.partner}`, code: { nested: 1 } }), Object.assign(new Error('y'), { code: 1.5 })];
  await runListener({ db: { collection: () => ({ find: () => { throw odd.shift(); } }) }, frames, log: (l) => lines.push(l), now: () => NOW, refreshMs: 0 });
  assert.deepEqual(lines.filter((l) => l.ev === 'error').map((l) => [l.name, l.code]), [['other', 'other'], ['Error', 'other']]);
});

// --- the gate's inputs, with the listener's grant only -------------------------------------------

test('state: never paused and no rate limit; nothing outside the grant is read', async () => {
  const db = fakeDb();
  const reads = createReads({ db, now: () => NOW });
  assert.deepEqual(await reads.state(WA.group, WA.partner), { isFollowUp: false, paused: false, rateLimited: null });
  assert.deepEqual(await reads.state(WA.unlisted, WA.partner), { isFollowUp: false, paused: false, rateLimited: null });
  for (const c of db.calls) assert.ok(FINDABLE.has(c.slice('find '.length)), c);
  assert.ok(!db.calls.some((c) => c.includes('ottistools_state')));
});

test("sent keys: Ottis's echo is skipped, a quote of Ottis wakes, a key Ottis did not send does not", async () => {
  const db = fakeDb();
  const mine = freshKey();
  const echo = freshKey();
  db.actions.push(sent('evt:20261210-aaaaaaaaaa', at(-60_000), [mine, echo]));
  const quoting = (key) => good({ sender: WA.tester, body: 'sure, that works', quotedMessage: { id: `true_${WA.group}_${key}_${WA.ottis}`, body: 'fake earlier reply' } });
  const lines = [];
  const code = await runListener({
    db,
    frames: of(frame(good({ key: echo, fromMe: true, author: WA.ottis })), frame(quoting(mine)), frame(quoting(freshKey()))),
    log: (l) => lines.push(l),
    now: () => NOW,
  });
  assert.equal(code, 1);
  const { counters } = lines.find((l) => l.ev === 'listener-stopped');
  assert.deepEqual([counters.ownEchoes, counters.inserted, counters.notWoken, counters.errors], [1, 1, 1, 0]);
  assert.equal(lines.find((l) => l.ev === 'inserted').reason, 'reply-to-claude');
  assert.equal(lines.find((l) => l.ev === 'not-woken').reason, 'not-addressed');
  assert.ok(db.calls.every((c) => c === 'insert events' || FINDABLE.has(c.slice('find '.length))), db.calls.join());
});

test('follow-up: Ottis sent under an earlier event of the same sender in the window; not another sender, not after the window', async () => {
  const db = fakeDb();
  let t = NOW;
  const lines = [];
  const plain = (sender, when) => frame(good({ sender, body: 'and the other one too please', ts: secs(when) - 1 }));
  async function* script() {
    yield frame(good({ body: 'Ottis, can you check the fake invoice?' }));
    // Ottis answered under that event, 10 s later
    db.actions.push(sent(db.events[0]._id, at(10_000)));
    t = at(20_000);
    yield plain(WA.partner, t);
    yield plain(WA.tester, t);
    // the window (45 s in the fake settings) is over
    t = at(120_000);
    yield plain(WA.partner, t);
  }
  await runListener({ db, frames: script(), log: (l) => lines.push(l), now: () => t });
  const outcomes = lines.filter((l) => l.ev === 'inserted' || l.ev === 'not-woken').map((l) => `${l.ev}:${l.reason}`);
  assert.deepEqual(outcomes, ['inserted:named', 'inserted:follow-up', 'not-woken:not-addressed', 'not-woken:not-addressed']);
  assert.equal(db.events.length, 2);
});

test('follow-up: a drafted answer (shadow mode) opens no window', async () => {
  const db = fakeDb();
  let t = NOW;
  const lines = [];
  async function* script() {
    yield frame(good({ body: 'Ottis, can you check the fake invoice?' }));
    // a draft: no key, no sent time
    db.actions.push({ ...sent(db.events[0]._id, at(10_000), []), status: 'drafted', sentAt: undefined });
    t = at(20_000);
    yield frame(good({ body: 'and the other one too please', ts: secs(t) - 1 }));
  }
  await runListener({ db, frames: script(), log: (l) => lines.push(l), now: () => t });
  const outcomes = lines.filter((l) => l.ev === 'inserted' || l.ev === 'not-woken').map((l) => `${l.ev}:${l.reason}`);
  assert.deepEqual(outcomes, ['inserted:named', 'not-woken:not-addressed']);
});

test('follow-up: measured from the message time, not from when the frame arrives', async () => {
  const db = fakeDb();
  let t = NOW;
  const lines = [];
  const plain = (when) => frame(good({ body: 'and the other one too please', ts: secs(when) }));
  async function* script() {
    yield frame(good({ body: 'Ottis, can you check the fake invoice?' }));
    db.actions.push(sent(db.events[0]._id, at(10_000)));
    // written 20 s in, read 100 s in: inside the window from the message, outside from now
    t = at(100_000);
    yield plain(at(20_000));
    // written before Ottis's send: no follow-up, though the send is in the window from now
    t = at(30_000);
    yield plain(at(5_000));
  }
  await runListener({ db, frames: script(), log: (l) => lines.push(l), now: () => t });
  const outcomes = lines.filter((l) => l.ev === 'inserted' || l.ev === 'not-woken').map((l) => `${l.ev}:${l.reason}`);
  assert.deepEqual(outcomes, ['inserted:named', 'inserted:follow-up', 'not-woken:not-addressed']);
});

test('logs: ids, codes and counts only; no text, number, key or password', async () => {
  const db = fakeDb();
  const lines = [];
  const msgs = [
    good({ body: 'Ottis, call me at +00 000 000 0001 about the fake invoice' }),
    good({ sender: WA.tester, body: 'nothing for you here, fake text only' }),
    good({ chat: WA.unlisted, body: 'Ottis, a fake message in an unlisted group' }),
  ];
  await runListener({ db, frames: of(...msgs.map(frame), frame(msgs[0])), log: (l) => lines.push(l), now: () => NOW });
  const text = JSON.stringify(lines);
  for (const m of msgs) assert.ok(!text.includes(m.body), 'no body text');
  for (const id of Object.values(WA)) assert.ok(!text.includes(id.split('@')[0]), 'no WhatsApp id');
  // an event id holds its date; past those, no run of 7 digits
  const withoutEventIds = text.split('"evt:').map((part, i) => (i === 0 ? part : part.slice(19))).join('');
  assert.ok(!/[0-9]{7}/.test(withoutEventIds), withoutEventIds);
  assert.deepEqual(lines.filter((l) => l.ev === 'duplicate').length, 1);
});

// --- the policy cache ---------------------------------------------------------------------------

test('policy: read once per refresh; before a good load, a failure waits for the refresh too', async () => {
  let t = NOW;
  let loads = 0;
  let fail = null;
  const policy = { ruleset: { version: 'fake', rules: [] }, directory: { chatByWaId: () => null } };
  const lines = [];
  const reads = createReads({ db: {}, now: () => t, log: (l) => lines.push(l), refreshMs: 1000, load: async () => { loads += 1; if (fail) throw fail; return policy; } });
  fail = new Error('loadPolicy: chats document "chat:x" is invalid');
  await assert.rejects(reads.loadPolicy(), /invalid/);
  await assert.rejects(reads.loadPolicy(), PolicyUnavailableError);
  assert.equal(loads, 1, 'no second read within the refresh');
  fail = null;
  t = at(1000);
  assert.equal(await reads.loadPolicy(), policy);
  assert.equal(await reads.loadPolicy(), policy);
  assert.equal(loads, 2);
  assert.deepEqual(lines, [{ ev: 'policy-load-failed', name: 'Error' }, { ev: 'policy-reloaded' }]);
});

test('policy: a failed reload keeps the last good one; stale is logged with its age once every STALE_EVERY tries', async () => {
  let t = NOW;
  let fail = null;
  const policy = { ruleset: { version: 'fake', rules: [] }, directory: { chatByWaId: () => null } };
  const lines = [];
  const reads = createReads({ db: {}, now: () => t, log: (l) => lines.push(l), refreshMs: 1000, load: async () => { if (fail) throw fail; return policy; } });
  assert.equal(await reads.loadPolicy(), policy);
  fail = new TypeError('a fake failure quoting chat:x');
  for (let i = 1; i <= 2 * STALE_EVERY; i++) {
    t = at(i * 1000);
    assert.equal(await reads.loadPolicy(), policy);
  }
  assert.deepEqual(lines, [
    { ev: 'policy-reload-failed', name: 'TypeError' },
    { ev: 'policy-stale', ageSec: STALE_EVERY },
    { ev: 'policy-stale', ageSec: 2 * STALE_EVERY },
  ]);
  fail = null;
  t = at(100_000);
  await reads.loadPolicy();
  assert.deepEqual(lines.at(-1), { ev: 'policy-reloaded' });
});

test('the follow-up looks through as many sends as the tools do', () => {
  const view = readFileSync(new URL('../../tools/events/view.ts', import.meta.url), 'utf8');
  const m = view.match(/const FOLLOW_UP_ACTIONS = ([0-9]+);/);
  assert.ok(m, 'tools/events/view.ts names FOLLOW_UP_ACTIONS');
  assert.equal(FOLLOW_UP_ACTIONS, Number(m[1]));
});

test('memory: the inserted events are kept by chat, at most MAX_REMEMBERED, and none older than 24 h', async () => {
  let t = NOW;
  const chats = new Map([[WA.group, { _id: 'chat:fake-group' }], [WA.passallGroup, { _id: 'chat:fake-passall-group' }]]);
  const reads = createReads({ db: {}, now: () => t, load: async () => ({ ruleset: {}, directory: { chatByWaId: (w) => chats.get(w) ?? null } }) });
  await reads.loadPolicy();
  const doc = (i, chat, when) => ({ _id: `evt:20261210-${String(i).padStart(10, 'a')}`, at: when, raw: { chat, sender: WA.partner } });
  reads.remember(doc(0, WA.group, at(-25 * 3600 * 1000)));
  reads.remember(doc(1, WA.group, NOW));
  assert.equal(reads.remembered(), 1, 'older than 24 h: dropped');
  reads.remember(doc(2, WA.unlisted, NOW));
  assert.equal(reads.remembered(), 1, 'a chat outside the directory is not kept');
  for (let i = 3; i < MAX_REMEMBERED + 10; i++) reads.remember(doc(i, i % 2 ? WA.group : WA.passallGroup, NOW));
  assert.equal(reads.remembered(), MAX_REMEMBERED);
});
