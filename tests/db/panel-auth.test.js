// Integration: the panel's sign-in, TOTP, sessions, tokens and audit with Better Auth on
// ottis_test, connected as ottis_panel (the panel's own, restricted user). Fake users only.
// Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Reads .env at run time, never prints it.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';
import { checkToolsToken, hashToken } from '../../auth/tokens.js';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { createAuth } from '../../panel/lib/server/auth.ts';
import { APPROVAL_CODE_REUSE_MS, claimApprovalCode, finishEnrollment, startEnrollment, stepUp, verifyApprovalCode } from '../../panel/lib/server/stepup.ts';
import { resetTwoFactor } from '../../panel/lib/server/users.ts';
import { checkTokenUse, createToken, killSwitch, listTokens, revokeToken, tokenStanding, tokenStore } from '../../panel/lib/server/token-service.ts';
import { verifyToken } from '../../panel/lib/server/tokens.ts';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const BASE = 'http://ottis-panel.localhost:4784';
const PASSWORD = 'fake password for tests only';
const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}`, import.meta.url), 'utf8'));

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) from a base32 secret. */
function totp(base32, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}
/** The code of the 30 s before (Better Auth accepts a step either side); a used code is used up, so later steps take the current one. */
const earlier = (base32) => totp(base32, Date.now() - 30_000);

let ip = 0;
const nextIp = () => `10.0.0.${(ip += 1)}`;

/** Cookies from a response, as a Cookie header (merged with earlier ones). */
function cookies(res, jar = new Map()) {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const [name, ...rest] = pair.split('=');
    const value = rest.join('=');
    if (value === '' || /max-age=0/i.test(c)) jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}
const cookieHeader = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

describe('panel auth and tokens (ottis_test, as ottis_panel)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
  let migrateClient;
  let client;
  let db;
  let auth;
  const authSecret = randomBytes(64).toString('base64');

  const post = (path, body, { jar, origin = BASE, client: clientIp = nextIp() } = {}) =>
    auth.handler(
      new Request(`${BASE}/api/auth${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, 'x-ottis-client-ip': clientIp, ...(jar ? { cookie: cookieHeader(jar) } : {}) },
        body: JSON.stringify(body),
      }),
    );
  const headersOf = (jar) => new Headers({ cookie: cookieHeader(jar), origin: BASE });

  async function newUser(email, role) {
    const r = await auth.api.createUser({ body: { email, password: PASSWORD, name: `Fake ${role}`, role } });
    return r.user.id;
  }

  async function signIn(email, password = PASSWORD) {
    const res = await post('/sign-in/email', { email, password });
    return { res, jar: cookies(res), body: await res.clone().json().catch(() => null) };
  }

  /** Signs in and enrolls TOTP through the panel's own enrollment functions; returns the secret and a session jar. */
  async function enroll(email) {
    const { jar } = await signIn(email);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const who = { userId: s.user.id, role: s.user.role, sessionId: s.session.id };
    const start = await startEnrollment(auth, db, headersOf(jar), who, PASSWORD);
    assert.equal(start.ok, true);
    assert.equal(start.backupCodes.length, 10);
    assert.equal(await finishEnrollment(auth, db, headersOf(jar), who, earlier(start.secret)), 'ok');
    return { secret: start.secret, userId: s.user.id };
  }

  before(async () => {
    const env = readEnv(new URL('../../.env', import.meta.url), ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_PANEL_PASSWORD']);
    const url = `mongodb://${env.OTTIS_BIND}:${env.OTTIS_MONGO_PORT}/${TEST_DB}?directConnection=true`;
    migrateClient = new MongoClient(url, { auth: { username: 'ottis_migrate', password: env.OTTIS_MONGO_MIGRATE_PASSWORD }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
    await migrateClient.connect();
    const mdb = migrateClient.db(TEST_DB);
    assert.equal(mdb.databaseName, 'ottis_test'); // before any write
    await mdb.dropDatabase();
    await migrate(mdb);
    client = new MongoClient(url, { auth: { username: 'ottis_panel', password: env.OTTIS_MONGO_PANEL_PASSWORD }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
    await client.connect();
    db = client.db(TEST_DB);
    auth = createAuth({ db, client, config: { authSecret, baseURL: BASE, origins: [BASE] } });
  });

  after(async () => {
    await client?.close();
    if (migrateClient) {
      const mdb = migrateClient.db(TEST_DB);
      assert.equal(mdb.databaseName, 'ottis_test');
      await mdb.dropDatabase();
      await migrateClient.close();
    }
  });

  test('the panel user cannot write the policy collections, nor create indexes', async () => {
    await assert.rejects(db.collection('chats').insertOne({ _id: 'chat:fake-probe' }), (e) => e.codeName === 'Unauthorized');
    await assert.rejects(db.collection('rules').deleteMany({}), (e) => e.codeName === 'Unauthorized');
    await assert.rejects(db.collection('ottismanager_audit').createIndex({ zz: 1 }), (e) => e.codeName === 'Unauthorized');
    await assert.rejects(db.collection('migrations').findOne({}), (e) => e.codeName === 'Unauthorized');
  });

  test('audit and alerts are append-only for the panel (TTL expires them, not the panel)', async () => {
    for (const c of ['ottismanager_audit', 'ottismanager_alerts']) {
      await db.collection(c).insertOne({ _id: `probe:${c}`, at: new Date(), type: 'probe' });
      await assert.rejects(db.collection(c).updateOne({ _id: `probe:${c}` }, { $set: { type: 'changed' } }), (e) => e.codeName === 'Unauthorized', c);
      await assert.rejects(db.collection(c).deleteOne({ _id: `probe:${c}` }), (e) => e.codeName === 'Unauthorized', c);
      await assert.rejects(db.collection(c).deleteMany({}), (e) => e.codeName === 'Unauthorized', c);
      await assert.rejects(db.collection(c).findOneAndUpdate({ _id: `probe:${c}` }, { $set: { type: 'changed' } }), (e) => e.codeName === 'Unauthorized', c);
    }
    // Cleaned up as ottis_migrate, so later assertions see only real entries.
    for (const c of ['ottismanager_audit', 'ottismanager_alerts']) await migrateClient.db(TEST_DB).collection(c).deleteOne({ _id: `probe:${c}` });
  });

  test('sign-up is disabled; only the allowlisted origin may post', async () => {
    const up = await post('/sign-up/email', { email: 'new@example.test', password: PASSWORD, name: 'x' });
    assert.ok(up.status >= 400, String(up.status));
    await newUser('origin@example.test', 'admin');
    const foreign = await post('/sign-in/email', { email: 'origin@example.test', password: PASSWORD }, { origin: 'http://evil.example' });
    assert.equal(foreign.status, 403);
  });

  test('an admin signs in; the session lasts 8 h and is never refreshed; failures are audited without the name', async () => {
    await newUser('admin@example.test', 'admin');
    const bad = await signIn('admin@example.test', 'wrong password, long enough');
    assert.equal(bad.res.status, 401);
    const { res, jar, body } = await signIn('admin@example.test');
    assert.equal(res.status, 200);
    assert.notEqual(body.twoFactorRedirect, true);
    assert.ok(jar.has('ottis-manager.session_token'));
    assert.match(res.headers.getSetCookie().join('\n'), /SameSite=Strict/i);
    assert.match(res.headers.getSetCookie().join('\n'), /HttpOnly/i);
    assert.ok(!/Domain=/i.test(res.headers.getSetCookie().join('\n')), 'host-only cookie (ottis-panel.localhost)');
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const ttl = new Date(s.session.expiresAt) - new Date(s.session.createdAt);
    assert.ok(Math.abs(ttl - 8 * 3600_000) < 5000, String(ttl));
    const failed = await db.collection('ottismanager_audit').find({ type: 'auth.login.failed' }).toArray();
    assert.ok(failed.length >= 1);
    assert.ok(!JSON.stringify(failed).includes('admin@example'));
  });

  test('TOTP: enrollment, then sign-in needs the code; trusted devices are refused', async () => {
    const { secret } = await enroll('admin@example.test');
    const first = await signIn('admin@example.test');
    assert.equal(first.body.twoFactorRedirect, true);
    assert.ok(!first.jar.has('ottis-manager.session_token'));
    const trust = await post('/two-factor/verify-totp', { code: totp(secret), trustDevice: true }, { jar: first.jar });
    assert.equal(trust.status, 400);
    const wrong = await post('/two-factor/verify-totp', { code: '000000' === totp(secret) ? '111111' : '000000' }, { jar: first.jar });
    assert.equal(wrong.status, 401);
    const ok = await post('/two-factor/verify-totp', { code: totp(secret) }, { jar: first.jar });
    assert.equal(ok.status, 200);
    const jar = cookies(ok, first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    assert.equal(s.user.twoFactorEnabled, true);
    assert.ok(await db.collection('ottismanager_audit').findOne({ type: 'auth.login.ok', 'meta.step': 'totp' }));
    assert.ok(await db.collection('ottismanager_audit').findOne({ type: 'auth.2fa.enroll' }));
  });

  test('a superadmin session lasts 1 h and raises an alert', async () => {
    await newUser('super@example.test', 'superadmin');
    const { secret } = await enroll('super@example.test');
    const first = await signIn('super@example.test');
    const ok = await post('/two-factor/verify-totp', { code: earlier(secret) }, { jar: first.jar });
    const jar = cookies(ok, first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const ttl = new Date(s.session.expiresAt) - new Date(s.session.createdAt);
    assert.ok(Math.abs(ttl - 3600_000) < 5000, String(ttl));
    assert.ok(await db.collection('ottismanager_alerts').findOne({ type: 'auth.superadmin-login' }));
    // Step-up: a fresh code is recorded for the session; wrong codes are counted and audited.
    const who = { userId: s.user.id, role: 'superadmin', sessionId: s.session.id };
    assert.equal(await stepUp(auth, db, headersOf(jar), who, '000000' === totp(secret) ? '111111' : '000000'), 'invalid');
    assert.equal(await stepUp(auth, db, headersOf(jar), who, totp(secret)), 'ok');
    const rec = await db.collection('ottismanager_stepup').findOne({ _id: s.session.id });
    assert.ok(rec.at instanceof Date && rec.userId === s.user.id);
  });

  test('an approval takes a code of its own: single-use, attempt-limited, and not a step-up', async () => {
    await newUser('approver@example.test', 'superadmin');
    const { secret, userId } = await enroll('approver@example.test');
    const first = await signIn('approver@example.test');
    const jar = cookies(await post('/two-factor/verify-totp', { code: earlier(secret) }, { jar: first.jar }), first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const who = { userId, role: 'superadmin', sessionId: s.session.id };
    const code = totp(secret);
    // Two approvals at once with one code: only one gets it.
    const both = await Promise.all([verifyApprovalCode(auth, db, headersOf(jar), who, code), verifyApprovalCode(auth, db, headersOf(jar), who, code)]);
    assert.deepEqual(both.sort(), ['ok', 'reused']);
    assert.equal(await verifyApprovalCode(auth, db, headersOf(jar), who, code), 'reused');
    assert.equal(await verifyApprovalCode(auth, db, headersOf(jar), who, code === '123456' ? '654321' : '123456'), 'invalid');
    // A good approval code is not a step-up for anything else.
    assert.equal(await db.collection('ottismanager_stepup').findOne({ _id: s.session.id }), null);
    // The used code is kept as a hash with the user, never as the code.
    // This user's (a step-up uses its code up too; other tests' users have theirs).
    const used = await db.collection('ottismanager_stepup').find({ _id: /^approval-code:/, userId }).toArray();
    // The approval code, and the enrollment's and sign-in's (one code, or two across a 30 s step).
    assert.ok([2, 3].includes(used.length), String(used.length));
    assert.ok(!JSON.stringify(used).includes(code));
    const failed = await db.collection('ottismanager_audit').find({ type: 'auth.stepup.failed', 'actor.userId': userId }).toArray();
    assert.deepEqual(failed.map((a) => a.meta.step).sort(), ['approval', 'approval-reused', 'approval-reused']);
    // The reuse window: a code marked used more than 3 minutes ago counts as new again.
    assert.equal(await claimApprovalCode(db, userId, '000001', new Date(Date.now() - APPROVAL_CODE_REUSE_MS - 1000)), true);
    assert.equal(await claimApprovalCode(db, userId, '000001'), true);
    assert.equal(await claimApprovalCode(db, userId, '000001'), false);
  });

  test('a code that signed in or finished enrollment is used up: not a step-up or an approval code too (B11 review)', async () => {
    await newUser('signin-code@example.test', 'superadmin');
    const { secret, userId } = await enroll('signin-code@example.test');
    const first = await signIn('signin-code@example.test');
    const code = totp(secret);
    const ok = await post('/two-factor/verify-totp', { code }, { jar: first.jar });
    assert.equal(ok.status, 200);
    const jar = cookies(ok, first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const who = { userId, role: 'superadmin', sessionId: s.session.id };
    assert.equal(await stepUp(auth, db, headersOf(jar), who, code), 'reused');
    assert.equal(await verifyApprovalCode(auth, db, headersOf(jar), who, code), 'reused');
    assert.equal(await db.collection('ottismanager_stepup').findOne({ _id: s.session.id }), null, 'no step-up recorded');
    // The enrollment's code (the 30 s before) is used up too.
    assert.equal(await stepUp(auth, db, headersOf(jar), who, earlier(secret)), 'reused');
  });

  test('five wrong step-up codes end every session of the user', async () => {
    await newUser('locked@example.test', 'admin');
    const { secret } = await enroll('locked@example.test');
    const first = await signIn('locked@example.test');
    const jar = cookies(await post('/two-factor/verify-totp', { code: totp(secret) }, { jar: first.jar }), first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const who = { userId: s.user.id, role: 'admin', sessionId: s.session.id };
    const bad = totp(secret) === '123456' ? '654321' : '123456';
    let last;
    for (let i = 0; i < 5; i++) last = await stepUp(auth, db, headersOf(jar), who, bad);
    assert.equal(last, 'locked');
    assert.equal(await auth.api.getSession({ headers: headersOf(jar) }), null);
  });

  test('concurrent wrong step-up codes cannot pass the limit: each attempt is reserved first', async () => {
    await newUser('race@example.test', 'admin');
    const { secret, userId } = await enroll('race@example.test');
    const first = await signIn('race@example.test');
    const jar = cookies(await post('/two-factor/verify-totp', { code: totp(secret) }, { jar: first.jar }), first.jar);
    const s = await auth.api.getSession({ headers: headersOf(jar) });
    const who = { userId, role: 'admin', sessionId: s.session.id };
    const bad = totp(secret) === '123456' ? '654321' : '123456';
    const results = await Promise.all(Array.from({ length: 12 }, () => stepUp(auth, db, headersOf(jar), who, bad)));
    assert.equal(results.filter((r) => r === 'invalid').length, 4, results.join(','));
    assert.equal(results.filter((r) => r === 'locked').length, 8, results.join(','));
    const failed = await db.collection('ottismanager_audit').find({ type: 'auth.stepup.failed', 'actor.userId': userId }).toArray();
    assert.deepEqual(failed.map((a) => a.meta.attempt).sort((a, b) => a - b), [1, 2, 3, 4, 5], 'exactly five codes were checked');
    assert.equal(await auth.api.getSession({ headers: headersOf(jar) }), null);
    // Still locked within the window, even with the right code and a new session.
    assert.equal(await stepUp(auth, db, headersOf(jar), who, totp(secret)), 'locked');
  });

  test('sign-in is rate limited per address, and a burst of failures raises an alert', async () => {
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await post('/sign-in/email', { email: 'nobody@example.test', password: 'wrong password, long enough' }, { client: '10.9.9.9' })).status);
    assert.equal(statuses.at(-1), 429, statuses.join(','));
    assert.ok(await db.collection('ottismanager_alerts').findOne({ type: 'auth.failed-burst' }));
  });

  test('tokens: shown once, verified per scope, revoked, killed, expired, rate limited, owner banned', async () => {
    const u = await db.collection('betterauth_user').findOne({ email: 'admin@example.test' });
    const viewer = { userId: String(u._id), role: 'admin' };
    const store = tokenStore(auth);

    const created = await createToken(auth, db, viewer, { kind: 'personal', purpose: 'Fake reader', scopes: ['policy:read', 'alerts:subscribe'], expiresInDays: 30 });
    assert.equal(created.ok, true);
    assert.match(created.key, /^ottis_[A-Za-z]{64}$/);
    const stored = await db.collection('betterauth_apikey').findOne({});
    assert.ok(stored.key !== created.key && !JSON.stringify(stored).includes(created.key), 'stored hashed');
    assert.equal((await checkTokenUse(auth, db, created.key, 'policy:read')).ok, true);
    assert.deepEqual(await verifyToken(created.key, 'engine:ask', store), { ok: false, reason: 'scope' });
    const listed = (await listTokens(auth, viewer.userId)).find((t) => t.id === created.token.id);
    assert.ok(listed.lastUsedAt, 'last use is tracked');
    assert.ok(!JSON.stringify(listed).includes(created.key));

    assert.deepEqual(await createToken(auth, db, viewer, { kind: 'personal', purpose: 'fake READER', scopes: ['policy:read'], expiresInDays: 30 }), { ok: false, why: 'purpose-taken' });
    assert.deepEqual(await createToken(auth, db, viewer, { kind: 'agent', purpose: 'Too long', scopes: ['policy:read'], expiresInDays: 31 }), { ok: false, why: 'lifetime' });
    assert.deepEqual(await createToken(auth, db, viewer, { kind: 'agent', purpose: 'Approver', scopes: ['rules:approve'], expiresInDays: 5 }), { ok: false, why: 'not-grantable' });

    assert.equal(await revokeToken(auth, db, viewer, created.token.id, false), true);
    assert.deepEqual(await verifyToken(created.key, 'policy:read', store), { ok: false, reason: 'revoked' });

    const agent = await createToken(auth, db, viewer, { kind: 'agent', purpose: 'Fake agent', scopes: ['engine:ask'], expiresInDays: 30 });
    assert.equal((await verifyToken(agent.key, 'engine:ask', store)).ok, true);
    const results = [];
    for (let i = 0; i < 30; i++) results.push((await verifyToken(agent.key, 'engine:ask', store)).reason ?? 'ok');
    assert.equal(results.at(-1), 'rate-limited', 'agent tokens: 30 a minute');
    assert.ok((await killSwitch(auth, db, { userId: 'someone', role: 'superadmin' })) >= 1);
    assert.deepEqual(await verifyToken(agent.key, 'engine:ask', store, { mode: 'revalidate' }), { ok: false, reason: 'revoked' });

    const short = await createToken(auth, db, viewer, { kind: 'personal', purpose: 'Fake short', scopes: ['policy:read'], expiresInDays: 1 });
    const ctx = await auth.$context;
    await ctx.adapter.update({ model: 'apikey', where: [{ field: 'id', value: short.token.id }], update: { expiresAt: new Date(Date.now() - 1000) } });
    assert.deepEqual(await verifyToken(short.key, 'policy:read', store), { ok: false, reason: 'expired' });

    const other = await createToken(auth, db, viewer, { kind: 'personal', purpose: 'Fake banned', scopes: ['policy:read'], expiresInDays: 5 });
    await ctx.internalAdapter.updateUser(viewer.userId, { banned: true });
    assert.deepEqual(await verifyToken(other.key, 'policy:read', store), { ok: false, reason: 'owner' });
    await ctx.internalAdapter.updateUser(viewer.userId, { role: 'user', banned: false });
    assert.deepEqual(await verifyToken(other.key, 'policy:read', store), { ok: false, reason: 'owner' });
    await ctx.internalAdapter.updateUser(viewer.userId, { role: 'admin' });
    assert.equal((await verifyToken(other.key, 'policy:read', store)).ok, true);

    // Nothing secret reached the audit or the alerts.
    const logged = JSON.stringify([await db.collection('ottismanager_audit').find({}).toArray(), await db.collection('ottismanager_alerts').find({}).toArray()]);
    for (const secret of [created.key, agent.key, short.key, other.key, PASSWORD, 'admin@example.test']) assert.ok(!logged.includes(secret));
    assert.ok(await db.collection('ottismanager_alerts').findOne({ type: 'token.killswitch' }));
    assert.ok(await db.collection('ottismanager_audit').findOne({ type: 'token.use' }));
  });

  // docs/phase-2b.md, section 3. The sessions and settings documents (the fake fixtures, with
  // settings.ottis.sessionId = session:ottis) go in through ottis_migrate: ottis_panel only reads
  // the policy. Creation reads them as ottis_panel, through Better Auth's real adapter.
  test('loop and session tokens: created through Better Auth, bound to live documents, never on the API', async () => {
    const mdb = migrateClient.db(TEST_DB);
    assert.equal(mdb.databaseName, 'ottis_test');
    await mdb.collection('sessions').insertMany([fixture('session/valid-ottis.json'), fixture('session/valid-peer.json')]);
    await mdb.collection('settings').insertOne(fixture('settings/valid-main.json'));
    await newUser('tools-super@example.test', 'superadmin');
    const { userId } = await enroll('tools-super@example.test');
    const viewer = { userId, role: 'superadmin' };
    const store = tokenStore(auth);
    const session = (over) => createToken(auth, db, viewer, { kind: 'session', purpose: 'Fake builder session', scopes: ['tools:ask-carlos', 'tools:relay'], expiresInDays: 30, sessionId: 'session:fake-builder', ...over });
    const loop = (purpose) => createToken(auth, db, viewer, { kind: 'loop', purpose, scopes: ['tools:loop'], expiresInDays: 90 });

    // Refused: a session that does not exist, and Ottis's own session.
    assert.deepEqual(await session({ purpose: 'Fake missing', sessionId: 'session:fake-missing' }), { ok: false, why: 'session-binding' });
    assert.deepEqual(await session({ purpose: 'Fake on ottis', sessionId: 'session:ottis' }), { ok: false, why: 'session-ottis' });

    // A good session token: stored hashed, bound, verified by the tools' check, refused by the API.
    const s = await session();
    assert.equal(s.ok, true);
    assert.match(s.key, /^ottis_[A-Za-z]{64}$/);
    assert.equal(s.token.sessionId, 'session:fake-builder');
    const live = async (id) => ({ ottisSessionId: 'session:ottis', session: await db.collection('sessions').findOne({ _id: id }) });
    const sRecord = await store.byHash(hashToken(s.key));
    const owner = await store.owner(userId);
    assert.equal(checkToolsToken(sRecord, owner, { kind: 'session', required: 'tools:relay', now: Date.now(), ...(await live('session:fake-builder')) }).ok, true);
    assert.deepEqual(await verifyToken(s.key, 'policy:read', store), { ok: false, reason: 'unknown' });
    // As the tools service will read them: the raw documents, not Better Auth's view.
    const raw = await db.collection('betterauth_apikey').findOne({ key: hashToken(s.key) });
    const rawUser = await db.collection('betterauth_user').findOne({ email: 'tools-super@example.test' });
    const rawCheck = checkToolsToken({ ...raw, id: String(raw._id) }, { ...rawUser, id: String(rawUser._id) }, { kind: 'session', required: 'tools:ask-carlos', now: Date.now(), ...(await live('session:fake-builder')) });
    assert.equal(rawCheck.ok, true, JSON.stringify(rawCheck));
    assert.equal(rawCheck.token.sessionId, 'session:fake-builder');

    // One active loop token: the first is bound to Ottis's session, a second is refused.
    const first = await loop('Fake loop one');
    assert.equal(first.ok, true);
    assert.equal(first.token.sessionId, 'session:ottis');
    const lRecord = await store.byHash(hashToken(first.key));
    assert.equal(checkToolsToken(lRecord, owner, { kind: 'loop', required: 'tools:loop', now: Date.now(), ...(await live('session:ottis')) }).ok, true);
    assert.deepEqual(await verifyToken(first.key, 'policy:read', store), { ok: false, reason: 'unknown' });
    assert.deepEqual(await loop('Fake loop two'), { ok: false, why: 'loop-active' });
    assert.equal(await db.collection('betterauth_apikey').countDocuments({ configId: 'loop', enabled: true }), 1);

    // Nothing secret reached the audit or the alerts.
    const logged = JSON.stringify([await db.collection('ottismanager_audit').find({}).toArray(), await db.collection('ottismanager_alerts').find({}).toArray()]);
    for (const secret of [s.key, first.key]) assert.ok(!logged.includes(secret));
  });

  // The proposals, the audit and the alerts go through ottis_migrate here (the live ottis_panel role gets the proposals only when mongo-init runs again;
  // its rights on them: tests/db/proposals.test.js).
  test("revoking a token, or the kill switch, withdraws that token's pending proposals", async () => {
    await newUser('proposer@example.test', 'admin');
    const { userId } = await enroll('proposer@example.test');
    const owner = { userId, role: 'admin' };
    const one = await createToken(auth, db, owner, { kind: 'agent', purpose: 'Fake proposer one', scopes: ['policy:read'], expiresInDays: 5 });
    const two = await createToken(auth, db, owner, { kind: 'agent', purpose: 'Fake proposer two', scopes: ['policy:read'], expiresInDays: 5 });
    const pending = (n, tokenId) => ({
      _id: `proposal:20261208-fakewdraw${n}`,
      at: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      by: { kind: 'token', id: userId, role: 'admin', tokenId, tokenKind: 'agent', purpose: 'fake' },
      op: 'update',
      collection: 'rules',
      docId: `rule:wake.fake-${n}`,
      base: null,
      baseDigest: null,
      change: { set: { priority: 1 } },
      reason: 'fake reason',
      review: {},
      status: 'pending',
    });
    const mdb = migrateClient.db(TEST_DB);
    assert.equal(mdb.databaseName, 'ottis_test');
    await mdb.collection('ottismanager_proposals').insertMany([pending(1, one.token.id), pending(2, two.token.id)]);
    const status = async (n) => (await mdb.collection('ottismanager_proposals').findOne({ _id: `proposal:20261208-fakewdraw${n}` })).status;
    assert.equal(await revokeToken(auth, mdb, owner, one.token.id, false), true);
    assert.equal(await status(1), 'withdrawn');
    assert.equal(await status(2), 'pending');
    await killSwitch(auth, mdb, { userId: 'someone', role: 'superadmin' });
    assert.equal(await status(2), 'withdrawn');
    assert.equal(await mdb.collection('ottismanager_audit').countDocuments({ type: 'proposal.withdraw', 'meta.why': { $in: ['token-revoked', 'kill-switch'] } }), 2);
    // Where each token stands now, for the approval page and the apply.
    assert.equal(await tokenStanding(auth, one.token.id), 'revoked');
    assert.equal(await tokenStanding(auth, 'fake-no-such-token'), 'unknown');
    await mdb.collection('ottismanager_proposals').deleteMany({ _id: /^proposal:20261208-fakewdraw/ });
  });

  test('resetting two-factor revokes every token of the user, audited', async () => {
    await newUser('reset-admin@example.test', 'superadmin');
    const { jar } = await signIn('reset-admin@example.test');
    const sa = await auth.api.getSession({ headers: headersOf(jar) });
    const actor = { userId: sa.user.id, role: 'superadmin' };
    await newUser('reset-me@example.test', 'admin');
    const { userId } = await enroll('reset-me@example.test');
    const owner = { userId, role: 'admin' };
    const a = await createToken(auth, db, owner, { kind: 'personal', purpose: 'Fake reset one', scopes: ['policy:read'], expiresInDays: 5 });
    const b = await createToken(auth, db, owner, { kind: 'agent', purpose: 'Fake reset two', scopes: ['engine:ask'], expiresInDays: 5 });
    const store = tokenStore(auth);
    assert.equal((await verifyToken(a.key, 'policy:read', store)).ok, true);
    assert.equal(await resetTwoFactor(auth, db, headersOf(jar), actor, userId), 'ok');
    assert.deepEqual(await verifyToken(a.key, 'policy:read', store), { ok: false, reason: 'revoked' });
    assert.deepEqual(await verifyToken(b.key, 'engine:ask', store), { ok: false, reason: 'revoked' });
    const entry = await db.collection('ottismanager_audit').findOne({ type: 'token.revoke', 'target.id': userId, 'meta.why': '2fa-reset' });
    assert.ok(entry, 'token.revoke audit entry');
    assert.equal(entry.meta.count, 2);
    assert.ok(await db.collection('ottismanager_audit').findOne({ type: 'auth.2fa.reset', 'target.id': userId }));
  });

  test('audit and alert TTLs are 180 days', async () => {
    // ottis_panel may not list the panel's own indexes: checked as ottis_migrate.
    const ttl = async (c) => (await migrateClient.db(TEST_DB).collection(c).indexes()).find((i) => i.name === 'at_ttl_180d')?.expireAfterSeconds;
    assert.equal(await ttl('ottismanager_audit'), 180 * 86400);
    assert.equal(await ttl('ottismanager_alerts'), 180 * 86400);
  });
});
