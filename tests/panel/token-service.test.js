// Panel: token creation for the tools' kinds and the kill switch, over a fake Better Auth adapter and database (docs/phase-2b.md §3):
// binding, one active loop token even in races, revocation, no key in the audit or alerts. No database, no network.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { checkToken, checkToolsToken } from '../../auth/tokens.js';
import { createToken, killSwitch, revokeToken } from '../../panel/lib/server/token-service.ts';

const NOW = Date.now();
const DAY = 86_400_000;
const SUPER = { userId: 'u-super', role: 'superadmin' };
const SUPER2 = { userId: 'u-super-2', role: 'superadmin' };
const ADMIN = { userId: 'u-admin', role: 'admin' };
const OTTIS = { _id: 'session:fake-ottis', name: 'fake ottis', kind: 'ottis', trust: 'internal-session' };
const SESSION = { _id: 'session:fake-builder', name: 'fake builder', kind: 'claude-code', trust: 'internal-session' };
const SETTINGS = { _id: 'settings:main', ottis: { sessionId: OTTIS._id } };

/** A point a creation stops at until the test opens it; `reached` tells the test it got there. */
function checkpoint() {
  let reach;
  let open;
  const reached = new Promise((r) => (reach = r));
  const opened = new Promise((r) => (open = r));
  return { reached, open: () => open(), wait: () => (reach(), opened) };
}

/**
 * Better Auth's adapter and createApiKey, in memory. Like Better Auth, createApiKey stamps the
 * creation time before the insert; `stops[name]` can hold a creation before and after its insert.
 */
function fakeAuth(docs = [], stops = {}) {
  const matches = (d, where = []) => where.every((w) => (w.operator === 'in' ? w.value.includes(d[w.field]) : d[w.field] === w.value));
  const adapter = {
    async findOne({ where }) {
      return docs.find((d) => matches(d, where)) ?? null;
    },
    async findMany({ where }) {
      return docs.filter((d) => matches(d, where));
    },
    async updateMany({ where, update }) {
      let n = 0;
      for (const d of docs) if (matches(d, where)) (Object.assign(d, update), n++);
      return n;
    },
    async update({ where, update }) {
      const d = docs.find((x) => matches(x, where));
      if (d) Object.assign(d, update);
      return d ?? null;
    },
  };
  let seq = 0;
  let clock = NOW;
  const api = {
    async createApiKey({ body }) {
      seq += 1;
      const n = seq;
      const createdAt = new Date((clock += 1000));
      await stops[body.name]?.before?.wait();
      const key = `ottis_${String.fromCharCode(64 + n).repeat(64)}`;
      const doc = {
        id: `fakekey${n}`,
        configId: body.configId,
        name: body.name,
        referenceId: body.userId,
        start: key.slice(0, 10),
        enabled: true,
        createdAt,
        expiresAt: new Date(NOW + body.expiresIn * 1000),
        permissions: JSON.stringify(body.permissions),
        metadata: body.metadata,
      };
      docs.push(doc);
      await stops[body.name]?.after?.wait();
      return { ...doc, key, permissions: body.permissions };
    },
  };
  return { auth: { $context: Promise.resolve({ adapter }), api }, docs };
}

function fakeDb({ sessions = [OTTIS, SESSION], settings = SETTINGS } = {}) {
  const written = [];
  const reads = [];
  return {
    written,
    reads,
    collection(name) {
      return {
        async insertOne(doc) {
          written.push({ name, doc });
          return {};
        },
        async updateMany() {
          return { modifiedCount: 0 };
        },
        async findOne(q) {
          reads.push(name);
          if (name === 'sessions') return sessions.find((s) => s._id === q._id) ?? null;
          if (name === 'settings') return settings && settings._id === q._id ? settings : null;
          return null;
        },
      };
    },
  };
}

const loopInput = (over = {}) => ({ kind: 'loop', purpose: 'Fake loop', scopes: ['tools:loop'], expiresInDays: 90, ...over });
const sessionInput = (over = {}) => ({ kind: 'session', purpose: 'Fake builder', scopes: ['tools:ask-carlos', 'tools:relay'], expiresInDays: 30, sessionId: SESSION._id, ...over });
const ownerOf = (viewer) => ({ id: viewer.userId, role: viewer.role, banned: false, banExpires: null, twoFactorEnabled: true });
const live = { loop: { ottisSessionId: OTTIS._id, session: OTTIS }, session: { ottisSessionId: OTTIS._id, session: SESSION } };
const activeLoops = (docs) => docs.filter((d) => d.configId === 'loop' && d.enabled === true).map((d) => d.id);

describe('creating loop and session tokens', () => {
  test('an admin cannot, and nothing about sessions or settings is read for it', async () => {
    const { auth, docs } = fakeAuth();
    const db = fakeDb();
    assert.deepEqual(await createToken(auth, db, ADMIN, loopInput()), { ok: false, why: 'beyond-role' });
    assert.deepEqual(await createToken(auth, db, ADMIN, sessionInput()), { ok: false, why: 'beyond-role' });
    assert.deepEqual(db.reads, []);
    assert.equal(docs.length, 0);
  });

  test('a session token is bound to its live, internal session; the binding holds at use', async () => {
    const { auth, docs } = fakeAuth();
    assert.deepEqual(await createToken(auth, fakeDb({ sessions: [OTTIS] }), SUPER, sessionInput()), { ok: false, why: 'session-binding' });
    assert.deepEqual(await createToken(auth, fakeDb({ sessions: [OTTIS, { ...SESSION, trust: 'external' }] }), SUPER, sessionInput()), { ok: false, why: 'session-binding' });
    assert.equal(docs.length, 0);
    const db = fakeDb();
    const r = await createToken(auth, db, SUPER, sessionInput());
    assert.equal(r.ok, true);
    assert.match(r.key, /^ottis_[A-Za-z]{64}$/);
    assert.equal(r.token.sessionId, 'session:fake-builder');
    assert.deepEqual(docs[0].metadata, { kind: 'session', scopes: ['tools:ask-carlos', 'tools:relay'], sessionId: 'session:fake-builder' });
    const alert = db.written.find((w) => w.doc.type === 'token.created');
    assert.deepEqual(alert.doc.ids, { userId: 'u-super', tokenId: 'fakekey1', kind: 'session', sessionId: 'session:fake-builder' });
    // The key is never in the audit or the alerts.
    assert.ok(!JSON.stringify(db.written).includes(r.key));
    // At use: verified for its scope and bound to the live document; never on the panel's API.
    assert.equal(checkToolsToken(docs[0], ownerOf(SUPER), { kind: 'session', required: 'tools:relay', now: NOW, ...live.session }).ok, true);
    assert.deepEqual(checkToken(docs[0], ownerOf(SUPER), { required: 'policy:read', now: NOW }), { ok: false, reason: 'unknown' });
  });

  test("a session token for Ottis's own session is refused, as is one when Ottis's session is not set", async () => {
    const { auth, docs } = fakeAuth();
    // Even if Ottis's session were stored looking like a peer session.
    const disguised = { ...OTTIS, kind: 'claude-code' };
    assert.deepEqual(await createToken(auth, fakeDb({ sessions: [disguised, SESSION] }), SUPER, sessionInput({ sessionId: OTTIS._id })), { ok: false, why: 'session-ottis' });
    assert.deepEqual(await createToken(auth, fakeDb({ settings: null }), SUPER, sessionInput()), { ok: false, why: 'ottis-session' });
    assert.equal(docs.length, 0);
  });

  test("a loop token needs Ottis's session in the settings, and its document with kind ottis", async () => {
    const { auth, docs } = fakeAuth();
    assert.deepEqual(await createToken(auth, fakeDb({ settings: null }), SUPER, loopInput()), { ok: false, why: 'ottis-session' });
    assert.deepEqual(await createToken(auth, fakeDb({ settings: { _id: 'settings:main', ottis: {} } }), SUPER, loopInput()), { ok: false, why: 'ottis-session' });
    assert.deepEqual(await createToken(auth, fakeDb({ sessions: [SESSION] }), SUPER, loopInput()), { ok: false, why: 'ottis-session' });
    assert.deepEqual(await createToken(auth, fakeDb({ sessions: [{ ...OTTIS, kind: 'agent' }] }), SUPER, loopInput()), { ok: false, why: 'ottis-session' });
    assert.equal(docs.length, 0);
    const r = await createToken(auth, fakeDb(), SUPER, loopInput());
    assert.equal(r.ok, true);
    assert.equal(r.token.sessionId, OTTIS._id);
    assert.equal(checkToolsToken(docs[0], ownerOf(SUPER), { kind: 'loop', required: 'tools:loop', now: NOW, ...live.loop }).ok, true);
  });

  test('one active loop token: a second is refused until the first is revoked or expired', async () => {
    const { auth, docs } = fakeAuth();
    const db = fakeDb();
    const first = await createToken(auth, db, SUPER, loopInput());
    assert.equal(first.ok, true);
    assert.deepEqual(await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop two' })), { ok: false, why: 'loop-active' });
    // Another superadmin's loop token counts too.
    assert.deepEqual(await createToken(auth, db, SUPER2, loopInput({ purpose: 'Fake loop three' })), { ok: false, why: 'loop-active' });
    assert.equal(await revokeToken(auth, db, SUPER, first.token.id, false), true);
    const second = await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop two' }));
    assert.equal(second.ok, true);
    // An expired loop token, or one without an expiry (never verifiable), does not count.
    docs.find((d) => d.id === second.token.id).expiresAt = new Date(NOW - 1);
    const third = await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop four' }));
    assert.equal(third.ok, true);
    docs.find((d) => d.id === third.token.id).expiresAt = null;
    assert.equal((await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop five' }))).ok, true);
  });
});

describe('two loop creations racing (both checked before either insert)', () => {
  test('the later insert lands after the earlier one looked again: the earlier stays, the later is refused, whatever the stamps say', async () => {
    // B is stamped first (the older createdAt) but its insert lands second: the case an
    // oldest-wins rule gets wrong, keeping both.
    const B = { before: checkpoint() };
    const { auth, docs } = fakeAuth([], { 'Fake loop B': B });
    const db = fakeDb();
    const pb = createToken(auth, db, SUPER2, loopInput({ purpose: 'Fake loop B' }));
    await B.before.reached; // B saw no loop token, was stamped, and waits to insert
    const a = await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop A' }));
    assert.equal(a.ok, true, 'A saw none, inserted, and looked again before B landed');
    B.before.open();
    assert.deepEqual(await pb, { ok: false, why: 'loop-active' });
    const bDoc = docs.find((d) => d.name === 'Fake loop B');
    assert.ok(bDoc.createdAt < docs.find((d) => d.name === 'Fake loop A').createdAt, 'B has the older stamp');
    assert.deepEqual(activeLoops(docs), [a.token.id]);
    assert.ok(db.written.some((w) => w.doc.type === 'token.create' && w.doc.outcome === 'denied'));
  });

  test('both inserts land before either looks again: both are refused, no key is shown, and a retry works', async () => {
    const A = { before: checkpoint(), after: checkpoint() };
    const B = { before: checkpoint(), after: checkpoint() };
    const { auth, docs } = fakeAuth([], { 'Fake loop A': A, 'Fake loop B': B });
    const db = fakeDb();
    const pa = createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop A' }));
    const pb = createToken(auth, db, SUPER2, loopInput({ purpose: 'Fake loop B' }));
    await Promise.all([A.before.reached, B.before.reached]); // both saw no loop token
    A.before.open();
    B.before.open();
    await Promise.all([A.after.reached, B.after.reached]); // both inserted
    A.after.open();
    B.after.open();
    assert.deepEqual(await pa, { ok: false, why: 'loop-active' });
    assert.deepEqual(await pb, { ok: false, why: 'loop-active' });
    assert.deepEqual(activeLoops(docs), []);
    assert.ok(!db.written.some((w) => w.doc.type === 'token.created'));
    // Tried again, alone: it goes through.
    assert.equal((await createToken(auth, db, SUPER, loopInput({ purpose: 'Fake loop C' }))).ok, true);
    assert.equal(activeLoops(docs).length, 1);
  });
});

describe('the kill switch and revocation, per kind', () => {
  const seed = () => [
    { id: 'k-personal', configId: 'personal', referenceId: 'u-admin', enabled: true, expiresAt: new Date(NOW + DAY), permissions: '{"policy":["read"]}' },
    { id: 'k-agent', configId: 'agent', referenceId: 'u-admin', enabled: true, expiresAt: new Date(NOW + DAY), permissions: '{"policy":["read"]}' },
    { id: 'k-loop', configId: 'loop', referenceId: 'u-super', enabled: true, expiresAt: new Date(NOW + DAY), permissions: '{"tools":["loop"]}', metadata: { sessionId: OTTIS._id } },
    { id: 'k-session', configId: 'session', referenceId: 'u-super', enabled: true, expiresAt: new Date(NOW + DAY), permissions: '{"tools":["relay"]}', metadata: { sessionId: SESSION._id } },
    { id: 'k-agent-old', configId: 'agent', referenceId: 'u-admin', enabled: false, expiresAt: new Date(NOW + DAY), permissions: '{"policy":["read"]}' },
  ];
  const scopeOf = { personal: 'policy:read', agent: 'policy:read', loop: 'tools:loop', session: 'tools:relay' };
  const ownerFor = (d) => ownerOf(d.referenceId === 'u-super' ? SUPER : ADMIN);
  const verify = (d) =>
    d.configId === 'loop' || d.configId === 'session'
      ? checkToolsToken(d, ownerFor(d), { kind: d.configId, required: scopeOf[d.configId], now: NOW, ...live[d.configId] })
      : checkToken(d, ownerFor(d), { required: scopeOf[d.configId], now: NOW });

  test('the kill switch disables agent, loop and session tokens; personal tokens keep working', async () => {
    const { auth, docs } = fakeAuth(seed());
    for (const d of docs.filter((x) => x.enabled)) assert.equal(verify(d).ok, true, d.id);
    const db = fakeDb();
    assert.equal(await killSwitch(auth, db, SUPER), 3);
    for (const id of ['k-agent', 'k-loop', 'k-session']) assert.deepEqual(verify(docs.find((d) => d.id === id)), { ok: false, reason: 'revoked' }, id);
    assert.equal(verify(docs.find((d) => d.id === 'k-personal')).ok, true);
    const logged = db.written.find((w) => w.doc.type === 'token.killswitch' && w.name !== 'ottismanager_alerts');
    assert.deepEqual(logged?.doc.meta, { count: 3, kinds: ['agent', 'loop', 'session'] });
  });

  test('revoking one token of each kind stops it at its next use', async () => {
    const { auth, docs } = fakeAuth(seed());
    for (const id of ['k-personal', 'k-agent', 'k-loop', 'k-session']) {
      assert.equal(await revokeToken(auth, fakeDb(), SUPER, id, true), true);
      assert.deepEqual(verify(docs.find((d) => d.id === id)), { ok: false, reason: 'revoked' }, id);
    }
  });
});
