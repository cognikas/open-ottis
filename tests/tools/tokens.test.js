// The token step: a Bearer token verified only through checkToolsToken against live documents, bad kinds, scopes and
// bindings refused, personal and agent tokens refused, a per-token rate limit counted in Mongo, token use audited once
// per token per minute, a burst of refusals alerted, and token.loop-expiring raised once per token.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { createTokenGate, bearerToken, DENIED_BURST } from '../../tools/tokens.ts';
import { auditWriter } from '../../tools/audit.ts';
import { alertRaiser } from '../../tools/alerts.ts';
import { apikeyDoc, NOW, RAW, seededDb, startApp } from './helpers.js';

const DAY = 24 * 60 * 60 * 1000;
const LOOP = { kind: 'loop', scope: 'tools:loop', route: 'call' };
const RELAY = { kind: 'session', scope: 'tools:relay', route: 'post' };

function gateOn(f, at = NOW) {
  const db = () => f.db;
  let clock = at;
  const gate = createTokenGate({ db, audit: auditWriter(db), raise: alertRaiser(db, () => new Date(clock)), now: () => clock });
  return { gate, setClock: (ms) => (clock = ms) };
}
const bearer = (raw) => `Bearer ${raw}`;
const WRITES = new Set(['insertOne', 'findOneAndUpdate', 'updateOne']);
const writesTo = (f, names) => f.ops.filter((o) => names.includes(o.coll) && WRITES.has(o.op));

describe('the Bearer header', () => {
  test('only "Bearer ottis_<64 letters>"', () => {
    assert.equal(bearerToken(bearer(RAW.loop)), RAW.loop);
    for (const h of [undefined, '', RAW.loop, `bearer ${RAW.loop}`, `Basic ${RAW.loop}`, `Bearer  ${RAW.loop}`, `Bearer ${RAW.loop} x`, `Bearer ${RAW.loop.slice(0, -1)}`, `Bearer ${RAW.loop}1`, ['Bearer', RAW.loop], 42]) {
      assert.equal(bearerToken(h), null, JSON.stringify(h)?.slice(0, 40));
    }
  });
});

describe('verification', () => {
  test('a good loop token passes, as the caller its record names', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    const r = await gate.check(bearer(RAW.loop), LOOP);
    assert.equal(r.ok, true);
    assert.deepEqual(r.caller, { id: String(f.keys.loop._id), userId: String(f.owner._id), kind: 'loop', scopes: ['tools:loop'], sessionId: 'session:ottis' });
  });

  test('the owner is found whether the reference is stored as an ObjectId or as its hex', async () => {
    const f = seededDb();
    f.keys.loop.referenceId = f.owner._id.toHexString();
    assert.equal((await gateOn(f).gate.check(bearer(RAW.loop), LOOP)).ok, true);
  });

  test('refusals: malformed, unknown, revoked, expired, owner', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    assert.deepEqual(await gate.check(undefined, LOOP), { ok: false, reason: 'malformed' });
    assert.deepEqual(await gate.check(`Basic ${RAW.loop}`, LOOP), { ok: false, reason: 'malformed' });
    assert.deepEqual(await gate.check(bearer(RAW.stranger), LOOP), { ok: false, reason: 'unknown' });
    f.keys.loop.enabled = false;
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'revoked' }, 'revoked, or the kill switch');
    f.keys.loop.enabled = true;
    f.keys.loop.expiresAt = new Date(NOW - 1);
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'expired' });
    f.keys.loop.expiresAt = null;
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'expired' }, 'a loop token must have an expiry');
    f.keys.loop.expiresAt = new Date(NOW + DAY);
    for (const [field, value] of [['banned', true], ['twoFactorEnabled', false], ['role', 'admin'], ['role', 'user']]) {
      const saved = f.owner[field];
      f.owner[field] = value;
      assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'owner' }, `${field} ${value}`);
      f.owner[field] = saved;
    }
    f.keys.loop.referenceId = new ObjectId();
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'owner' }, 'an owner that does not exist');
  });

  test('kinds: a session token on a loop route, a loop token on a session route, personal and agent tokens: unknown', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    assert.deepEqual(await gate.check(bearer(RAW.session), LOOP), { ok: false, reason: 'unknown' });
    assert.deepEqual(await gate.check(bearer(RAW.loop), RELAY), { ok: false, reason: 'unknown' });
    for (const raw of [RAW.personal, RAW.agent]) {
      assert.deepEqual(await gate.check(bearer(raw), LOOP), { ok: false, reason: 'unknown' });
      assert.deepEqual(await gate.check(bearer(raw), RELAY), { ok: false, reason: 'unknown' });
    }
  });

  test('scopes: a session token without the scope the route needs is refused; scopes a kind cannot hold void the token', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    assert.equal((await gate.check(bearer(RAW.session), RELAY)).ok, true);
    f.keys.session.permissions = JSON.stringify({ tools: ['ask-carlos'] });
    assert.deepEqual(await gate.check(bearer(RAW.session), RELAY), { ok: false, reason: 'scope' });
    assert.equal((await gate.check(bearer(RAW.session), { ...RELAY, scope: ['tools:ask-carlos', 'tools:relay'] })).ok, true, 'either scope');
    f.keys.session.permissions = JSON.stringify({ tools: ['relay', 'loop'] });
    assert.deepEqual(await gate.check(bearer(RAW.session), RELAY), { ok: false, reason: 'owner' }, 'tools:loop on a session token');
    f.keys.loop.permissions = JSON.stringify({ policy: ['read'] });
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'owner' });
  });

  test("a broken binding: Ottis's session moved, its document is gone or of another kind; a session bound to Ottis or to a missing document", async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    const settings = f.docs('settings')[0];
    const ottis = f.docs('sessions').find((s) => s._id === 'session:ottis');
    const peer = f.docs('sessions').find((s) => s._id === 'session:fake-builder');
    const refused = async (raw, need) => {
      const r = await gate.check(bearer(raw), need);
      assert.deepEqual(r, { ok: false, reason: 'binding' });
    };
    settings.ottis.sessionId = 'session:fake-other';
    await refused(RAW.loop, LOOP);
    settings.ottis.sessionId = 'session:ottis';
    ottis.kind = 'claude-code';
    await refused(RAW.loop, LOOP);
    ottis.kind = 'ottis';
    peer.trust = 'external';
    await refused(RAW.session, RELAY);
    peer.trust = 'internal-session';
    f.keys.session.metadata = JSON.stringify({ sessionId: 'session:ottis' });
    await refused(RAW.session, RELAY);
    f.keys.session.metadata = JSON.stringify({ sessionId: 'session:fake-missing' });
    await refused(RAW.session, RELAY);
    f.keys.session.metadata = undefined;
    await refused(RAW.session, RELAY);
    delete settings.ottis;
    await refused(RAW.loop, LOOP);
  });

  test('the database down is an error (503 upstream), never a pass', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    f.state.failing.add('settings');
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'error' });
    f.state.failing.clear();
    f.state.failing.add('ottistools_ratelimit');
    assert.deepEqual(await gate.check(bearer(RAW.loop), LOOP), { ok: false, reason: 'error' }, 'no rate count, no pass');
  });

  test('find only: the gate never writes to the apikey, user, sessions or settings documents (no lastRequest)', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    for (let i = 0; i < 5; i += 1) await gate.check(bearer(RAW.loop), LOOP);
    await gate.check(bearer(RAW.stranger), LOOP);
    assert.deepEqual(writesTo(f, ['betterauth_apikey', 'betterauth_user', 'sessions', 'settings']), []);
    assert.equal(f.keys.loop.lastRequest, null);
    const reads = new Set(f.ops.filter((o) => ['betterauth_apikey', 'betterauth_user', 'sessions', 'settings'].includes(o.coll)).map((o) => o.op));
    assert.deepEqual([...reads], ['findOne']);
  });
});

describe('rate limits, counted in Mongo', () => {
  test('loop: 240 a minute; the 241st is refused with Retry-After; the next minute starts again', async () => {
    const f = seededDb();
    const { gate, setClock } = gateOn(f);
    for (let i = 1; i <= 240; i += 1) assert.equal((await gate.check(bearer(RAW.loop), LOOP)).ok, true, `call ${i}`);
    const r = await gate.check(bearer(RAW.loop), LOOP);
    assert.equal(r.reason, 'rate-limited');
    assert.equal(r.retryAfterSec, 30, 'NOW is 30 s into its minute');
    setClock(NOW + 30_000);
    assert.equal((await gate.check(bearer(RAW.loop), LOOP)).ok, true);
  });

  test('a restart does not reset the count (a new gate on the same database)', async () => {
    const f = seededDb();
    const first = gateOn(f).gate;
    for (let i = 0; i < 30; i += 1) await first.check(bearer(RAW.session), RELAY);
    const restarted = gateOn(f).gate;
    assert.equal((await restarted.check(bearer(RAW.session), RELAY)).reason, 'rate-limited', 'session: 30 a minute');
    assert.equal((await restarted.check(bearer(RAW.loop), LOOP)).ok, true, 'per token');
    const counts = f.docs('ottistools_ratelimit').filter((d) => d._id.startsWith('tok:'));
    assert.ok(counts.every((d) => d.at instanceof Date && Number.isInteger(d.n)));
  });
});

describe('audit and alerts of token use', () => {
  test('use is audited once per token per minute, without the token', async () => {
    const f = seededDb();
    const { gate, setClock } = gateOn(f);
    for (let i = 0; i < 3; i += 1) await gate.check(bearer(RAW.loop), LOOP);
    setClock(NOW + 60_000);
    await gate.check(bearer(RAW.loop), LOOP);
    const uses = f.docs('ottistools_audit').filter((d) => d.type === 'token.use');
    assert.equal(uses.length, 2);
    assert.deepEqual(uses[0], { _id: `token.use:${f.keys.loop._id}:2026-12-09T15:00:00.000Z`, at: new Date('2026-12-09T15:00:00.000Z'), type: 'token.use', caller: { tokenId: String(f.keys.loop._id), kind: 'loop' }, scope: 'tools:loop' });
    assert.ok(!JSON.stringify(f.docs('ottistools_audit')).includes(RAW.loop.slice(6, 30)));
  });

  test('refusals with no token record are one summary entry a minute; 40 of them cannot push out a real token\'s refusal', async () => {
    const f = seededDb();
    const { gate, setClock } = gateOn(f);
    for (let i = 0; i < 40; i += 1) await gate.check(i % 2 ? bearer(i % 4 === 1 ? RAW.stranger : RAW.personal) : 'Bearer nope', LOOP);
    const entries = (type) => f.docs('ottistools_audit').filter((d) => d.type === type);
    assert.equal(entries('token.denied').length, 0, 'no entry each');
    // A real token's refusal right after the flood still gets its own entry.
    f.keys.loop.enabled = false;
    await gate.check(bearer(RAW.loop), LOOP);
    assert.deepEqual(entries('token.denied').map((d) => [d.reason, d.caller.tokenId]), [['revoked', String(f.keys.loop._id)]]);
    // The minute's summary is written once the minute is over: by the next refusal, or by the flush.
    assert.equal(entries('token.denied.summary').length, 0, 'not while the minute runs');
    setClock(NOW + 60_000);
    await gate.check(undefined, LOOP);
    const [summary] = entries('token.denied.summary');
    assert.deepEqual(summary, { _id: 'token.denied.summary:2026-12-09T15:00:00.000Z', at: new Date('2026-12-09T15:00:00.000Z'), type: 'token.denied.summary', total: 40, counts: { malformed: 20, unknown: 20 } });
    assert.equal(await gate.flushDenied(NOW + 120_000), 1, 'the second minute, by the flush');
    assert.equal(await gate.flushDenied(NOW + 120_000), 0, 'once');
    assert.equal(entries('token.denied.summary').length, 2);
  });

  test('refusals tied to a token record: at most 30 entries a minute', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    f.keys.loop.enabled = false;
    for (let i = 0; i < 40; i += 1) await gate.check(bearer(RAW.loop), LOOP);
    const denied = f.docs('ottistools_audit').filter((d) => d.type === 'token.denied');
    assert.equal(denied.length, 30);
    assert.deepEqual(Object.keys(denied[1]).sort(), ['_id', 'at', 'caller', 'reason', 'route', 'type']);
  });

  test(`the ${DENIED_BURST}th refusal in a minute raises tools.token-denied-burst once; a lost one is raised on the next refusal`, async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    for (let i = 0; i < 20; i += 1) await gate.check('Bearer nope', LOOP);
    const bursts = () => f.docs('ottismanager_alerts').filter((a) => a.type === 'tools.token-denied-burst');
    assert.equal(bursts().length, 1);
    assert.deepEqual(bursts()[0].ids, { count: DENIED_BURST });
    assert.equal(bursts()[0].severity, 'warning');
    const g = seededDb();
    const second = gateOn(g).gate;
    const err = console.error;
    console.error = () => undefined;
    try {
      g.state.failing.add('ottismanager_alerts');
      for (let i = 0; i < DENIED_BURST; i += 1) await second.check('Bearer nope', LOOP);
      g.state.failing.clear();
    } finally {
      console.error = err;
    }
    assert.equal(g.docs('ottismanager_alerts').length, 0);
    await second.check('Bearer nope', LOOP);
    assert.deepEqual(g.docs('ottismanager_alerts').map((a) => [a.type, a.ids.count]), [['tools.token-denied-burst', DENIED_BURST + 1]]);
  });

  test('a refused token of the right kind is audited with its id; the binding says why', async () => {
    const f = seededDb();
    const { gate } = gateOn(f);
    f.docs('settings')[0].ottis.sessionId = 'session:fake-other';
    await gate.check(bearer(RAW.loop), LOOP);
    const [entry] = f.docs('ottistools_audit').filter((d) => d.type === 'token.denied');
    assert.equal(entry.reason, 'binding');
    assert.equal(entry.why, 'id');
    assert.deepEqual(entry.caller, { tokenId: String(f.keys.loop._id), kind: 'loop' });
  });
});

describe('token.loop-expiring', () => {
  test('raised once per loop token expiring within 14 days, even across restarts', async () => {
    const f = seededDb();
    f.keys.loop.expiresAt = new Date(NOW + 10 * DAY);
    const later = apikeyDoc(RAW.loop2, 'loop', f.owner, { expiresAt: new Date(NOW + 30 * DAY) });
    const disabled = apikeyDoc(RAW.loop2, 'loop', f.owner, { expiresAt: new Date(NOW + 3 * DAY), enabled: false });
    f.docs('betterauth_apikey').push(later, disabled);
    f.keys.session.expiresAt = new Date(NOW + 2 * DAY);
    assert.equal(await gateOn(f).gate.checkExpiring(), 1);
    assert.equal(await gateOn(f).gate.checkExpiring(), 0, 'a restarted service does not raise it again');
    const alerts = f.docs('ottismanager_alerts').filter((a) => a.type === 'token.loop-expiring');
    assert.equal(alerts.length, 1);
    assert.deepEqual(alerts[0].ids, { tokenId: String(f.keys.loop._id), kind: 'loop' });
    assert.equal(alerts[0].severity, 'warning');
    const marker = f.docs('ottistools_ratelimit').find((d) => d._id.startsWith('once:'));
    assert.deepEqual(marker, { _id: `once:token.loop-expiring:${f.keys.loop._id}`, at: f.keys.loop.expiresAt }, 'kept until the token expires (then the TTL)');
    const entry = f.docs('ottistools_audit').find((d) => d.type === 'alert.raised');
    assert.equal(entry._id, `alert:token.loop-expiring:${f.keys.loop._id}`);
    // The alert is stored before its marker.
    const order = f.ops.filter((o) => o.op === 'insertOne' && ['ottismanager_alerts', 'ottistools_ratelimit'].includes(o.coll)).map((o) => o.coll);
    assert.deepEqual(order, ['ottismanager_alerts', 'ottistools_ratelimit']);
  });

  test('an alert that cannot be stored leaves no marker, so the next check raises it', async () => {
    const f = seededDb();
    f.keys.loop.expiresAt = new Date(NOW + 10 * DAY);
    const err = console.error;
    console.error = () => undefined;
    try {
      f.state.failing.add('ottismanager_alerts');
      assert.equal(await gateOn(f).gate.checkExpiring(), 0);
      assert.equal(f.docs('ottistools_ratelimit').filter((d) => d._id.startsWith('once:')).length, 0, 'no marker');
      f.state.failing.clear();
      assert.equal(await gateOn(f).gate.checkExpiring(), 1);
      // A failed audit entry after the alert does not raise it again.
      f.keys.loop2 = apikeyDoc(RAW.loop2, 'loop', f.owner, { expiresAt: new Date(NOW + 5 * DAY) });
      f.docs('betterauth_apikey').push(f.keys.loop2);
      f.state.failing.add('ottistools_audit');
      assert.equal(await gateOn(f).gate.checkExpiring(), 1);
      f.state.failing.clear();
      assert.equal(await gateOn(f).gate.checkExpiring(), 0);
    } finally {
      console.error = err;
    }
    assert.equal(f.docs('ottismanager_alerts').filter((a) => a.type === 'token.loop-expiring').length, 2);
  });
});

describe('over HTTP', () => {
  test('401 with WWW-Authenticate, 403 for a scope, 429 with Retry-After, 503 when the database is down; never which check failed', async () => {
    // A session route: the session token needs tools:relay.
    const routes = [{ name: 'post', method: 'POST', path: 'post', kind: 'session', scope: 'tools:relay', body: 'json', handle: async ({ res }) => res.end('{}') }];
    const t = await startApp({ routes });
    try {
      for (const token of [undefined, RAW.stranger, RAW.personal, RAW.agent, RAW.session]) {
        const r = await t.request({ path: '/tools/v1/definitions', token });
        assert.equal(r.status, 401, String(token).slice(0, 8));
        assert.equal(r.headers['www-authenticate'], 'Bearer');
        assert.deepEqual(r.json, { error: 'unauthorized', message: 'A valid token is required.' });
      }
      const post = (token) => t.request({ method: 'POST', path: '/tools/v1/post', token, headers: { 'content-type': 'application/json' }, body: '{}' });
      assert.equal((await post(RAW.session)).status, 200);
      assert.equal((await post(RAW.loop)).status, 401, 'the loop token cannot call session endpoints');
      t.keys.session.permissions = JSON.stringify({ tools: ['ask-carlos'] });
      const scope = await post(RAW.session);
      assert.equal(scope.status, 403);
      assert.deepEqual(scope.json, { error: 'forbidden', message: 'This request is not allowed.' });
      t.state.failing.add('betterauth_user');
      const down = await t.request({ path: '/tools/v1/definitions', token: RAW.loop });
      assert.equal(down.status, 503);
      assert.equal(down.json.error, 'unavailable');
      t.state.failing.clear();
      for (let i = 0; i < 240; i += 1) await t.gate.check(bearer(RAW.loop), LOOP);
      const limited = await t.request({ path: '/tools/v1/definitions', token: RAW.loop });
      assert.equal(limited.status, 429);
      assert.equal(limited.headers['retry-after'], '30');
      assert.equal(limited.json.error, 'rate-limited');
    } finally {
      await t.close();
    }
  });
});
