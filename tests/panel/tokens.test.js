// Panel: token verification (valid, expired, revoked, wrong scope, malformed, owner changes; loop
// and session tokens refused on the panel's API) and creation planning (limits and scopes per kind,
// one purpose, no wildcard; the loop and session rules). Fake store, no database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { TOKEN_RE, expiringLoopViews, hashToken, lifetimeLimits, planToken, standingOf, tokenScopes, tokenView, verifyToken } from '../../panel/lib/server/tokens.ts';
import { TOKEN_CREATE_KINDS, TOKEN_CREATE_MAX_DAYS, isValid } from '../../panel/lib/server/validate.ts';
import { TOKEN_KINDS } from '../../panel/lib/server/auth-options.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const KEY = `ottis_${'abcdEFGH'.repeat(8)}`;

async function makeStore(over = {}) {
  const hash = await hashToken(KEY);
  const record = {
    id: 'tok1',
    configId: 'personal',
    referenceId: 'u1',
    name: 'fake purpose',
    enabled: true,
    expiresAt: new Date(NOW + 86_400_000),
    permissions: JSON.stringify({ policy: ['read'], alerts: ['subscribe'] }),
    ...over.record,
  };
  const owner = { id: 'u1', role: 'admin', banned: false, banExpires: null, twoFactorEnabled: true, ...over.owner };
  const calls = { consume: 0 };
  return {
    calls,
    async byHash(h) {
      if (over.throws) throw new Error('db down');
      return h === hash ? record : null;
    },
    async owner(id) {
      return over.noOwner || id !== owner.id ? null : owner;
    },
    async consume() {
      calls.consume += 1;
      return over.consume ?? { valid: true };
    },
  };
}

describe('verifyToken', () => {
  test('a valid token with the scope passes, and the use is counted', async () => {
    const store = await makeStore();
    const r = await verifyToken(KEY, 'policy:read', store, { now: NOW });
    assert.deepEqual(r, { ok: true, token: { id: 'tok1', userId: 'u1', kind: 'personal', scopes: ['policy:read', 'alerts:subscribe'], role: 'admin', purpose: 'fake purpose' } });
    assert.equal(store.calls.consume, 1);
  });

  test('malformed tokens are refused before any lookup', async () => {
    const store = await makeStore();
    for (const raw of [undefined, null, 42, '', 'ottis_', `ottis_${'a'.repeat(63)}`, `ottis_${'a'.repeat(65)}`, `OTTIS_${'a'.repeat(64)}`, `ottis_${'a'.repeat(63)}1`, ` ${KEY}`, { $ne: null }]) {
      assert.deepEqual(await verifyToken(raw, 'policy:read', store, { now: NOW }), { ok: false, reason: 'malformed' }, String(raw));
    }
    assert.ok(TOKEN_RE.test(KEY));
  });

  test('an unknown token, or one of another configuration, is refused', async () => {
    assert.deepEqual(await verifyToken(`ottis_${'Z'.repeat(64)}`, 'policy:read', await makeStore(), { now: NOW }), { ok: false, reason: 'unknown' });
    assert.deepEqual(await verifyToken(KEY, 'policy:read', await makeStore({ record: { configId: 'default' } }), { now: NOW }), { ok: false, reason: 'unknown' });
  });

  test('revoked and expired tokens are refused without counting a use', async () => {
    const revoked = await makeStore({ record: { enabled: false } });
    assert.deepEqual(await verifyToken(KEY, 'policy:read', revoked, { now: NOW }), { ok: false, reason: 'revoked' });
    const expired = await makeStore({ record: { expiresAt: new Date(NOW - 1) } });
    assert.deepEqual(await verifyToken(KEY, 'policy:read', expired, { now: NOW }), { ok: false, reason: 'expired' });
    assert.equal(revoked.calls.consume + expired.calls.consume, 0);
  });

  test('the wrong scope is refused', async () => {
    assert.deepEqual(await verifyToken(KEY, 'engine:ask', await makeStore(), { now: NOW }), { ok: false, reason: 'scope' });
  });

  test("the owner's state is checked at every use: deleted, banned, demoted, unenrolled", async () => {
    const cases = [
      { noOwner: true },
      { owner: { banned: true } },
      { owner: { banned: true, banExpires: new Date(NOW + 1000) } },
      { owner: { role: 'user' } },
      { owner: { role: null } },
      { owner: { twoFactorEnabled: false } },
      // A token whose stored scopes are not grantable stops.
      { record: { permissions: JSON.stringify({ rules: ['approve'] }) } },
      { record: { permissions: JSON.stringify({ users: ['manage'] }) } },
      { record: { permissions: 'not json' } },
    ];
    for (const c of cases) assert.deepEqual(await verifyToken(KEY, 'policy:read', await makeStore(c), { now: NOW }), { ok: false, reason: 'owner' }, JSON.stringify(c));
  });

  test('a ban that has run out does not stop the token', async () => {
    const r = await verifyToken(KEY, 'policy:read', await makeStore({ owner: { banned: true, banExpires: new Date(NOW - 1000) } }), { now: NOW });
    assert.equal(r.ok, true);
  });

  test("Better Auth's own refusals map to reasons (rate limit, expiry, disabled)", async () => {
    const reason = async (code) => (await verifyToken(KEY, 'policy:read', await makeStore({ consume: { valid: false, code } }), { now: NOW })).reason;
    assert.equal(await reason('RATE_LIMITED'), 'rate-limited');
    assert.equal(await reason('USAGE_EXCEEDED'), 'rate-limited');
    assert.equal(await reason('KEY_EXPIRED'), 'expired');
    assert.equal(await reason('KEY_DISABLED'), 'revoked');
    assert.equal(await reason('INVALID_API_KEY'), 'unknown');
  });

  test('a store error denies (fail closed)', async () => {
    assert.deepEqual(await verifyToken(KEY, 'policy:read', await makeStore({ throws: true }), { now: NOW }), { ok: false, reason: 'error' });
  });

  test('revalidation re-reads the token and owner without counting a use', async () => {
    const store = await makeStore();
    assert.equal((await verifyToken(KEY, 'alerts:subscribe', store, { now: NOW, mode: 'revalidate' })).ok, true);
    assert.equal(store.calls.consume, 0);
  });

  test('/api/v1 and /ws/alerts refuse loop and session tokens, whatever they hold, without counting a use', async () => {
    const superadmin = { owner: { role: 'superadmin' } };
    const cases = [
      { configId: 'loop', permissions: JSON.stringify({ tools: ['loop'] }), metadata: { sessionId: 'session:fake-ottis' } },
      { configId: 'session', permissions: JSON.stringify({ tools: ['ask-carlos', 'relay'] }), metadata: { sessionId: 'session:fake-builder' } },
      // Even one that somehow holds an API scope.
      { configId: 'loop', permissions: JSON.stringify({ policy: ['read'] }) },
      { configId: 'session', permissions: JSON.stringify({ policy: ['read'] }) },
    ];
    for (const record of cases) {
      for (const mode of ['use', 'revalidate']) {
        const store = await makeStore({ ...superadmin, record });
        assert.deepEqual(await verifyToken(KEY, 'policy:read', store, { now: NOW, mode }), { ok: false, reason: 'unknown' }, `${record.configId} ${mode}`);
        assert.equal(store.calls.consume, 0);
      }
    }
  });

  test('a personal or agent token holding a tools scope stops (the kind allows only the API scopes)', async () => {
    for (const configId of ['personal', 'agent']) {
      const store = await makeStore({ owner: { role: 'superadmin' }, record: { configId, permissions: JSON.stringify({ policy: ['read'], tools: ['relay'] }) } });
      assert.deepEqual(await verifyToken(KEY, 'policy:read', store, { now: NOW }), { ok: false, reason: 'owner' }, configId);
    }
  });

  test('the owner checked is the one the token names', async () => {
    const store = await makeStore();
    const wrong = { ...store, owner: async () => ({ id: 'u2', role: 'admin', banned: false, banExpires: null, twoFactorEnabled: true }) };
    assert.deepEqual(await verifyToken(KEY, 'policy:read', wrong, { now: NOW }), { ok: false, reason: 'owner' });
  });
});

describe('planToken (creation)', () => {
  const plan = (over = {}, active = []) => planToken('admin', { kind: 'personal', purpose: 'Read the policy', scopes: ['policy:read'], expiresInDays: 30, ...over }, { activePurposes: active });

  test('a personal token: 30 days by default, at most 90; an agent token at most 30', () => {
    assert.equal(TOKEN_KINDS.personal.defaultDays, 30);
    assert.equal(TOKEN_KINDS.personal.maxDays, 90);
    assert.equal(TOKEN_KINDS.personal.perMinute, 60);
    assert.equal(TOKEN_KINDS.agent.maxDays, 30);
    assert.equal(TOKEN_KINDS.agent.perMinute, 30);
    assert.equal(TOKEN_KINDS.agent.dailyProposeCap, 20);
    assert.equal(plan({ expiresInDays: 90 }).ok, true);
    assert.deepEqual(plan({ expiresInDays: 91 }), { ok: false, why: 'lifetime' });
    assert.deepEqual(plan({ kind: 'agent', expiresInDays: 31 }), { ok: false, why: 'lifetime' });
    assert.deepEqual(plan({ expiresInDays: 0 }), { ok: false, why: 'lifetime' });
    assert.deepEqual(plan({ expiresInDays: 1.5 }), { ok: false, why: 'lifetime' });
  });

  test('what is stored: name = purpose, seconds, statements, metadata (agent carries the daily cap)', () => {
    const p = plan({ kind: 'agent', scopes: ['engine:ask', 'policy:read'] });
    assert.equal(p.ok, true);
    assert.deepEqual(p.plan, {
      configId: 'agent',
      name: 'Read the policy',
      expiresIn: 30 * 86400,
      permissions: { engine: ['ask'], policy: ['read'] },
      metadata: { kind: 'agent', scopes: ['engine:ask', 'policy:read'], dailyProposeCap: 20 },
    });
  });

  test('scopes: never-grantable and wildcard are refused; rules:propose is grantable', () => {
    assert.equal(plan({ scopes: ['rules:propose'] }).ok, true);
    assert.deepEqual(plan({ scopes: ['rules:approve'] }), { ok: false, why: 'not-grantable' });
    assert.deepEqual(plan({ scopes: ['users:manage'] }), { ok: false, why: 'not-grantable' });
    assert.deepEqual(plan({ scopes: ['policy:*'] }), { ok: false, why: 'not-grantable' });
  });

  test('one purpose per token: the same purpose twice among active tokens is refused', () => {
    assert.deepEqual(plan({}, ['read the POLICY']), { ok: false, why: 'purpose-taken' });
    assert.equal(plan({}, ['another purpose']).ok, true);
  });

  test("the lifetime refusal and the form's validation follow TOKEN_KINDS (no copy to drift)", () => {
    assert.equal(lifetimeLimits(), Object.entries(TOKEN_KINDS).map(([k, l]) => `${k} ${l.maxDays} days`).join(', '));
    assert.match(lifetimeLimits(), /personal 90 days.*agent 30 days.*loop 90 days.*session 30 days/);
    const body = (kind, expiresInDays) => ({ kind, purpose: 'Fake purpose', scopes: ['policy:read'], expiresInDays });
    const longest = Math.max(...Object.values(TOKEN_KINDS).map((l) => l.maxDays));
    assert.deepEqual([...TOKEN_CREATE_KINDS].sort(), Object.keys(TOKEN_KINDS).sort());
    assert.equal(TOKEN_CREATE_MAX_DAYS, longest);
    for (const [kind, l] of Object.entries(TOKEN_KINDS)) {
      assert.equal(isValid('tokenCreate', body(kind, l.maxDays)), true, kind);
      assert.equal(isValid('tokenCreate', body(kind, longest + 1)), false, kind);
    }
    for (const kind of ['default', 'admin', 'tools', 'Loop', '']) assert.equal(isValid('tokenCreate', body(kind, 1)), false, kind);
  });

  test('personal and agent tokens never hold a tools scope, nor a session', () => {
    for (const kind of ['personal', 'agent']) {
      for (const s of ['tools:loop', 'tools:ask-carlos', 'tools:relay']) {
        assert.deepEqual(planToken('superadmin', { kind, purpose: 'Fake tools', scopes: [s], expiresInDays: 5 }, { activePurposes: [] }), { ok: false, why: 'kind-scope' }, `${kind} ${s}`);
      }
      assert.deepEqual(planToken('superadmin', { kind, purpose: 'Fake bound', scopes: ['policy:read'], expiresInDays: 5, sessionId: 'session:fake-builder' }, { activePurposes: [] }), { ok: false, why: 'session-unexpected' });
    }
  });
});

describe('planToken: loop and session tokens (docs/phase-2b.md, section 3)', () => {
  const SESSION = { _id: 'session:fake-builder', name: 'fake builder', kind: 'claude-code', trust: 'internal-session' };
  const OTTIS = { _id: 'session:fake-ottis', name: 'fake ottis', kind: 'ottis', trust: 'internal-session' };
  const session = (over = {}, ctx = {}, role = 'superadmin') =>
    planToken(
      role,
      { kind: 'session', purpose: 'Fake builder session', scopes: ['tools:ask-carlos', 'tools:relay'], expiresInDays: 30, sessionId: SESSION._id, ...over },
      { activePurposes: [], session: SESSION, ottisSessionId: OTTIS._id, ...ctx },
    );
  const loop = (over = {}, ctx = {}, role = 'superadmin') =>
    planToken(role, { kind: 'loop', purpose: 'Fake loop', scopes: ['tools:loop'], expiresInDays: 90, ...over }, { activePurposes: [], activeLoopTokens: 0, ottisSessionId: OTTIS._id, session: OTTIS, ...ctx });

  test('limits: loop at most 90 days and 240 a minute; session at most 30 days and 30 a minute', () => {
    assert.equal(TOKEN_KINDS.loop.maxDays, 90);
    assert.equal(TOKEN_KINDS.loop.perMinute, 240);
    assert.equal(TOKEN_KINDS.loop.expiryAlertDays, 14);
    assert.equal(TOKEN_KINDS.session.maxDays, 30);
    assert.equal(TOKEN_KINDS.session.perMinute, 30);
    assert.equal(loop().ok, true);
    assert.deepEqual(loop({ expiresInDays: 91 }), { ok: false, why: 'lifetime' });
    assert.equal(session().ok, true);
    assert.deepEqual(session({ expiresInDays: 31 }), { ok: false, why: 'lifetime' });
  });

  test('a superadmin only: an admin is refused before anything else', () => {
    assert.deepEqual(loop({}, {}, 'admin'), { ok: false, why: 'beyond-role' });
    assert.deepEqual(session({}, {}, 'admin'), { ok: false, why: 'beyond-role' });
    assert.deepEqual(session({ scopes: ['tools:relay'] }, {}, 'admin'), { ok: false, why: 'beyond-role' });
  });

  test('scopes per kind: loop holds tools:loop only; session one or both of ask-carlos and relay', () => {
    assert.equal(session({ scopes: ['tools:ask-carlos'] }).ok, true);
    assert.equal(session({ scopes: ['tools:relay'] }).ok, true);
    assert.deepEqual(session({ scopes: [] }), { ok: false, why: 'no-scopes' });
    assert.deepEqual(session({ scopes: ['tools:loop'] }), { ok: false, why: 'kind-scope' });
    assert.deepEqual(session({ scopes: ['tools:relay', 'policy:read'] }), { ok: false, why: 'kind-scope' });
    assert.deepEqual(loop({ scopes: ['tools:loop', 'tools:relay'] }), { ok: false, why: 'kind-scope' });
    assert.deepEqual(loop({ scopes: ['engine:ask'] }), { ok: false, why: 'kind-scope' });
    assert.deepEqual(loop({ scopes: ['rules:approve'] }), { ok: false, why: 'not-grantable' });
  });

  test('a session token: its sessions document exists now, an internal claude-code or agent session', () => {
    assert.deepEqual(session({ sessionId: undefined }), { ok: false, why: 'session-required' });
    assert.deepEqual(session({ sessionId: 'session:Fake' }), { ok: false, why: 'session-required' });
    assert.deepEqual(session({}, { session: null }), { ok: false, why: 'session-binding' }, 'missing');
    assert.deepEqual(session({}, { session: { ...SESSION, trust: 'external' } }), { ok: false, why: 'session-binding' }, 'external');
    assert.deepEqual(session({}, { session: { ...SESSION, kind: 'ottis' } }), { ok: false, why: 'session-binding' }, "Ottis's own");
    assert.deepEqual(session({}, { session: { ...SESSION, _id: 'session:fake-other' } }), { ok: false, why: 'session-binding' }, 'another document');
    assert.equal(session({}, { session: { ...SESSION, kind: 'agent' } }).ok, true);
  });

  test("a session token is never bound to Ottis's own session (settings.ottis.sessionId), which must be known", () => {
    // Even a document that claims to be a peer session, when its id is Ottis's.
    assert.deepEqual(session({ sessionId: OTTIS._id }, { session: { ...OTTIS, kind: 'claude-code' } }), { ok: false, why: 'session-ottis' });
    assert.deepEqual(session({}, { ottisSessionId: SESSION._id }), { ok: false, why: 'session-ottis' });
    assert.deepEqual(session({}, { ottisSessionId: undefined }), { ok: false, why: 'ottis-session' });
  });

  test("a loop token: bound to settings.ottis.sessionId, whose document exists with kind ottis; one active at a time", () => {
    assert.deepEqual(loop({}, { ottisSessionId: undefined }), { ok: false, why: 'ottis-session' });
    assert.deepEqual(loop({}, { ottisSessionId: 'nope' }), { ok: false, why: 'ottis-session' });
    assert.deepEqual(loop({}, { session: null }), { ok: false, why: 'ottis-session' }, 'no document');
    assert.deepEqual(loop({}, { session: { ...OTTIS, kind: 'claude-code' } }), { ok: false, why: 'ottis-session' }, 'not kind ottis');
    assert.deepEqual(loop({}, { session: { ...OTTIS, _id: 'session:fake-other' } }), { ok: false, why: 'ottis-session' }, 'another document');
    assert.deepEqual(loop({}, { activeLoopTokens: 1 }), { ok: false, why: 'loop-active' });
    // Not counted: fails closed.
    assert.deepEqual(loop({}, { activeLoopTokens: undefined }), { ok: false, why: 'loop-active' });
    assert.deepEqual(loop({ sessionId: 'session:fake-ottis' }), { ok: false, why: 'session-unexpected' });
  });

  test('what is stored: the binding goes in the metadata', () => {
    assert.deepEqual(session().plan, {
      configId: 'session',
      name: 'Fake builder session',
      expiresIn: 30 * 86400,
      permissions: { tools: ['ask-carlos', 'relay'] },
      metadata: { kind: 'session', scopes: ['tools:ask-carlos', 'tools:relay'], sessionId: 'session:fake-builder' },
    });
    assert.deepEqual(loop().plan, {
      configId: 'loop',
      name: 'Fake loop',
      expiresIn: 90 * 86400,
      permissions: { tools: ['loop'] },
      metadata: { kind: 'loop', scopes: ['tools:loop'], sessionId: 'session:fake-ottis' },
    });
  });
});

describe('token views', () => {
  test('a view never carries the key or its hash', () => {
    const v = tokenView({ id: 't', configId: 'personal', name: 'p', start: 'ottis_abcdXYZ', key: 'HASHVALUE', referenceId: 'u', enabled: true, createdAt: new Date(NOW), expiresAt: new Date(NOW + 1), permissions: '{"policy":["read"]}' }, NOW);
    assert.equal(v.start, 'ottis_abcd…');
    assert.equal(v.status, 'active');
    assert.ok(!JSON.stringify(v).includes('HASHVALUE'));
    assert.equal(tokenView({ id: 't', enabled: false }, NOW).status, 'revoked');
    assert.equal(tokenView({ id: 't', enabled: true, expiresAt: new Date(NOW - 1) }, NOW).status, 'expired');
    assert.deepEqual(tokenScopes('{"policy":["read"]}'), ['policy:read']);
  });

  test('a loop or session token shows the session it is bound to', () => {
    const base = { id: 't', referenceId: 'u', enabled: true, expiresAt: new Date(NOW + 1) };
    assert.equal(tokenView({ ...base, configId: 'session', metadata: { sessionId: 'session:fake-builder' } }, NOW).sessionId, 'session:fake-builder');
    assert.equal(tokenView({ ...base, configId: 'loop', metadata: '{"sessionId":"session:fake-ottis"}' }, NOW).sessionId, 'session:fake-ottis');
    assert.equal(tokenView({ ...base, configId: 'personal', metadata: { sessionId: 'session:fake-builder' } }, NOW).sessionId, null);
  });

  test("the tokens page's notice: active loop tokens expiring within 14 days", () => {
    const view = (id, configId, days, enabled = true) => tokenView({ id, configId, name: `fake ${id}`, referenceId: 'u', enabled, expiresAt: new Date(NOW + days * 86_400_000) }, NOW);
    const views = [view('a', 'loop', 3), view('b', 'loop', 20), view('c', 'loop', 3, false), view('d', 'session', 3), view('e', 'loop', -1)];
    assert.deepEqual(expiringLoopViews(views, NOW), [{ id: 'a', purpose: 'fake a', daysLeft: 3 }]);
  });
});

describe("a token's standing (for its proposals, at approve and at apply)", () => {
  const record = { configId: 'agent', referenceId: 'u1', enabled: true, expiresAt: new Date(NOW + 86_400_000), permissions: JSON.stringify({ policy: ['read'], rules: ['propose'] }) };
  const owner = { id: 'u1', role: 'admin', banned: false, banExpires: null, twoFactorEnabled: true };

  test('active, revoked, expired, unknown', () => {
    assert.equal(standingOf(record, owner, NOW), 'active');
    assert.equal(standingOf({ ...record, enabled: false }, owner, NOW), 'revoked');
    assert.equal(standingOf({ ...record, expiresAt: new Date(NOW - 1) }, owner, NOW), 'expired');
    assert.equal(standingOf(null, owner, NOW), 'unknown');
    assert.equal(standingOf({ ...record, configId: 'other' }, owner, NOW), 'unknown');
    // Proposals come only from personal and agent tokens.
    assert.equal(standingOf({ ...record, configId: 'loop', permissions: JSON.stringify({ tools: ['loop'] }) }, { ...owner, role: 'superadmin' }, NOW), 'unknown');
  });

  test('the owner banned, deleted, demoted or without two-factor: not active', () => {
    assert.equal(standingOf(record, { ...owner, banned: true }, NOW), 'owner');
    assert.equal(standingOf(record, { ...owner, banned: true, banExpires: new Date(NOW - 1) }, NOW), 'active', 'a ban that has run out');
    assert.equal(standingOf(record, null, NOW), 'owner');
    assert.equal(standingOf(record, { ...owner, role: 'user' }, NOW), 'owner');
    assert.equal(standingOf(record, { ...owner, twoFactorEnabled: false }, NOW), 'owner');
  });
});
