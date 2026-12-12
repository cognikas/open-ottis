// The token core (auth/tokens.js; docs/phase-2b.md §3): every kind x scope, both entry points, revocation, expiry and bindings.
// Pure: no database, no network.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import {
  API_KINDS,
  API_SCOPES,
  GRANTABLE_SCOPES,
  KILL_SWITCH_KINDS,
  KIND_SCOPES,
  NEVER_GRANTABLE,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLES,
  SUPERADMIN_KINDS,
  TOKEN_KINDS,
  TOOLS_KINDS,
  TOOLS_SCOPES,
  checkLoopBinding,
  checkOwner,
  checkRecord,
  checkSessionBinding,
  checkToken,
  checkToolsToken,
  expiringLoopTokens,
  hashToken,
  isActive,
  isTokenFormat,
  scopesAllowed,
  scopesToStatements,
} from '../../auth/tokens.js';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DAY = 86_400_000;
const KINDS = ['personal', 'agent', 'loop', 'session'];
const SCOPES = ['policy:read', 'engine:ask', 'alerts:subscribe', 'rules:propose', 'tools:loop', 'tools:ask-carlos', 'tools:relay'];
// What each kind may hold, written out rather than derived from the module.
const ALLOWED = {
  personal: ['policy:read', 'engine:ask', 'alerts:subscribe', 'rules:propose'],
  agent: ['policy:read', 'engine:ask', 'alerts:subscribe', 'rules:propose'],
  loop: ['tools:loop'],
  session: ['tools:ask-carlos', 'tools:relay'],
};
const OTTIS = { _id: 'session:fake-ottis', name: 'fake ottis', kind: 'ottis', trust: 'internal-session' };
const BUILDER = { _id: 'session:fake-builder', name: 'fake builder', kind: 'claude-code', trust: 'internal-session' };
// The live data each tools kind is bound against, when all is well.
const LIVE = { loop: { ottisSessionId: OTTIS._id, session: OTTIS }, session: { ottisSessionId: OTTIS._id, session: BUILDER } };

const owner = (over = {}) => ({ id: 'u1', role: 'superadmin', banned: false, banExpires: null, twoFactorEnabled: true, ...over });
const record = (kind, scopes, over = {}) => ({
  id: 'tok1',
  configId: kind,
  referenceId: 'u1',
  name: 'fake purpose',
  enabled: true,
  expiresAt: new Date(NOW + DAY),
  permissions: JSON.stringify(scopesToStatements(scopes)),
  ...(kind === 'session' ? { metadata: JSON.stringify({ sessionId: BUILDER._id }) } : {}),
  ...(kind === 'loop' ? { metadata: JSON.stringify({ sessionId: OTTIS._id }) } : {}),
  ...over,
});
/** Each kind through its own entry point, as its caller would. */
const verify = (rec, o, required, live) =>
  TOOLS_KINDS.includes(rec.configId)
    ? checkToolsToken(rec, o, { kind: rec.configId, required, now: NOW, ...(live ?? LIVE[rec.configId]) })
    : checkToken(rec, o, { required, now: NOW });

describe('format and hash', () => {
  test("the hash is Better Auth's defaultKeyHasher, as the panel uses it (stored keys are found)", async () => {
    // Resolved from the panel's own dependencies: the copy that stores the keys.
    const require = createRequire(new URL('../../panel/package.json', import.meta.url));
    const { defaultKeyHasher } = await import(pathToFileURL(require.resolve('@better-auth/api-key')).href);
    const letters = (n) => [...randomBytes(n)].map((b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'[b % 52]).join('');
    const keys = [`ottis_${'abcdEFGH'.repeat(8)}`, `ottis_${'Z'.repeat(64)}`, ...Array.from({ length: 20 }, () => `ottis_${letters(64)}`), 'not a token', ''];
    for (const k of keys) assert.equal(hashToken(k), await defaultKeyHasher(k), k.slice(0, 10));
    assert.match(hashToken(keys[0]), /^[A-Za-z0-9_-]{43}$/);
  });

  test('format: ottis_ and 64 letters, a string, nothing else', () => {
    assert.equal(isTokenFormat(`ottis_${'a'.repeat(64)}`), true);
    for (const raw of [undefined, null, 42, '', 'ottis_', `ottis_${'a'.repeat(63)}`, `ottis_${'a'.repeat(65)}`, `OTTIS_${'a'.repeat(64)}`, `ottis_${'a'.repeat(63)}1`, ` ottis_${'a'.repeat(64)}`, `ottis_${'a'.repeat(64)}\n`, { $ne: null }]) {
      assert.equal(isTokenFormat(raw), false, String(raw));
    }
    assert.throws(() => hashToken(null), TypeError);
  });
});

describe('kinds, scopes and roles', () => {
  test('lifetimes and rates per kind (Carlos 5/12 and 9/12)', () => {
    assert.deepEqual(Object.keys(TOKEN_KINDS).sort(), [...KINDS].sort());
    assert.deepEqual(TOKEN_KINDS.personal, { defaultDays: 30, maxDays: 90, perMinute: 60 });
    assert.deepEqual(TOKEN_KINDS.agent, { defaultDays: 30, maxDays: 30, perMinute: 30, dailyProposeCap: 20 });
    assert.deepEqual(TOKEN_KINDS.loop, { defaultDays: 90, maxDays: 90, perMinute: 240, expiryAlertDays: 14 });
    assert.deepEqual(TOKEN_KINDS.session, { defaultDays: 30, maxDays: 30, perMinute: 30 });
  });

  test('which kinds go where: the API, the tools, superadmin-only creation, the kill switch', () => {
    assert.deepEqual([...API_KINDS], ['personal', 'agent']);
    assert.deepEqual([...TOOLS_KINDS], ['loop', 'session']);
    assert.deepEqual([...SUPERADMIN_KINDS], ['loop', 'session']);
    assert.deepEqual([...KILL_SWITCH_KINDS].sort(), ['agent', 'loop', 'session']);
  });

  test('the tools scopes are the superadmin role only; nothing never-grantable is grantable', () => {
    for (const s of TOOLS_SCOPES) {
      assert.equal(ROLE_PERMISSIONS.superadmin.includes(s), true, s);
      assert.equal(ROLE_PERMISSIONS.admin.includes(s), false, s);
      assert.equal(PERMISSIONS.includes(s), true, s);
    }
    for (const s of NEVER_GRANTABLE) assert.equal(GRANTABLE_SCOPES.includes(s), false, s);
    assert.deepEqual([...GRANTABLE_SCOPES].sort(), [...SCOPES].sort());
  });

  test('the shared tables cannot be changed at run time', () => {
    for (const t of [ROLES, PERMISSIONS, API_SCOPES, TOOLS_SCOPES, GRANTABLE_SCOPES, NEVER_GRANTABLE, KILL_SWITCH_KINDS, ROLE_PERMISSIONS, ROLE_PERMISSIONS.admin, ROLE_PERMISSIONS.superadmin, KIND_SCOPES, TOKEN_KINDS]) {
      assert.equal(Object.isFrozen(t), true);
    }
    for (const k of KINDS) assert.equal(Object.isFrozen(KIND_SCOPES[k]) && Object.isFrozen(TOKEN_KINDS[k]), true, k);
    assert.throws(() => KIND_SCOPES.personal.push('tools:loop'), TypeError);
  });

  test('every kind x scope, for each role: allowed only on its kind, and only within the role', () => {
    for (const kind of KINDS) {
      for (const scope of SCOPES) {
        const onKind = ALLOWED[kind].includes(scope);
        assert.deepEqual(scopesAllowed('superadmin', [scope], kind), onKind ? { ok: true } : { ok: false, why: 'kind-scope' }, `superadmin ${kind} ${scope}`);
        const admin = !onKind ? { ok: false, why: 'kind-scope' } : scope.startsWith('tools:') ? { ok: false, why: 'beyond-role' } : { ok: true };
        assert.deepEqual(scopesAllowed('admin', [scope], kind), admin, `admin ${kind} ${scope}`);
      }
    }
  });
});

describe('verification at use: every kind x scope, through its entry point', () => {
  test('a token of each kind holding each scope: verified only where the kind allows it, for that scope', () => {
    for (const kind of KINDS) {
      for (const scope of SCOPES) {
        const r = verify(record(kind, [scope]), owner(), scope);
        if (ALLOWED[kind].includes(scope)) {
          const token = { id: 'tok1', userId: 'u1', kind, scopes: [scope], role: 'superadmin', purpose: 'fake purpose' };
          assert.deepEqual(r, { ok: true, token: TOOLS_KINDS.includes(kind) ? { ...token, sessionId: LIVE[kind].session._id } : token }, `${kind} ${scope}`);
          // Another scope of the same kind is not implied.
          for (const other of ALLOWED[kind].filter((s) => s !== scope)) assert.deepEqual(verify(record(kind, [scope]), owner(), other), { ok: false, reason: 'scope' }, `${kind} ${scope} for ${other}`);
        } else {
          assert.deepEqual(r, { ok: false, reason: 'owner' }, `${kind} ${scope}`);
        }
      }
    }
  });

  test('checkToken and its parts refuse loop and session tokens, even when asked for those kinds', () => {
    for (const [kind, scope] of [['loop', 'tools:loop'], ['session', 'tools:relay']]) {
      const rec = record(kind, [scope]);
      assert.deepEqual(checkToken(rec, owner(), { kinds: [kind], required: scope, now: NOW }), { ok: false, reason: 'unknown' }, kind);
      assert.deepEqual(checkToken(rec, owner(), { kinds: KINDS, required: null, now: NOW }), { ok: false, reason: 'unknown' }, kind);
      assert.deepEqual(checkToken(rec, owner(), { required: scope, now: NOW }), { ok: false, reason: 'unknown' }, kind);
      assert.deepEqual(checkRecord(rec, { kinds: KINDS, now: NOW }), { ok: false, reason: 'unknown' }, kind);
      assert.deepEqual(checkOwner(rec, owner(), { now: NOW }), { ok: false, reason: 'unknown' }, kind);
    }
    // Personal and agent tokens pass the parts.
    assert.deepEqual(checkRecord(record('agent', ['policy:read']), { now: NOW }), { ok: true });
    assert.deepEqual(checkOwner(record('agent', ['policy:read']), owner(), { now: NOW }), { ok: true });
  });

  test('checkToolsToken accepts only the kind its caller names: the loop token cannot call session endpoints, and the reverse', () => {
    const loop = record('loop', ['tools:loop']);
    const session = record('session', ['tools:ask-carlos', 'tools:relay']);
    assert.deepEqual(checkToolsToken(loop, owner(), { kind: 'session', required: 'tools:loop', now: NOW, ...LIVE.loop }), { ok: false, reason: 'unknown' });
    assert.deepEqual(checkToolsToken(session, owner(), { kind: 'loop', required: 'tools:relay', now: NOW, ...LIVE.session }), { ok: false, reason: 'unknown' });
    for (const configId of ['personal', 'agent', 'default', 'Loop', '__proto__', 'toString', null, undefined]) {
      assert.deepEqual(checkToolsToken({ ...loop, configId }, owner(), { kind: 'loop', required: 'tools:loop', now: NOW, ...LIVE.loop }), { ok: false, reason: 'unknown' }, String(configId));
    }
    assert.deepEqual(checkToolsToken(null, owner(), { kind: 'loop', required: 'tools:loop', now: NOW, ...LIVE.loop }), { ok: false, reason: 'unknown' });
  });

  test('checkToolsToken: either of several scopes (the inbox), and a call that cannot be right throws', () => {
    const relayOnly = record('session', ['tools:relay']);
    assert.equal(checkToolsToken(relayOnly, owner(), { kind: 'session', required: ['tools:ask-carlos', 'tools:relay'], now: NOW, ...LIVE.session }).ok, true);
    assert.deepEqual(checkToolsToken(relayOnly, owner(), { kind: 'session', required: ['tools:ask-carlos'], now: NOW, ...LIVE.session }), { ok: false, reason: 'scope' });
    for (const bad of [{ kind: 'personal', required: 'policy:read' }, { kind: undefined, required: 'tools:relay' }, { kind: 'session', required: null }, { kind: 'session', required: undefined }, { kind: 'session', required: [] }]) {
      assert.throws(() => checkToolsToken(relayOnly, owner(), { ...bad, now: NOW, ...LIVE.session }), TypeError, JSON.stringify(bad));
    }
  });

  test('checkToolsToken refuses a token whose binding fails, with the reason', () => {
    const session = record('session', ['tools:relay']);
    const loop = record('loop', ['tools:loop']);
    const s = (live) => checkToolsToken(session, owner(), { kind: 'session', required: 'tools:relay', now: NOW, ...live });
    const l = (live) => checkToolsToken(loop, owner(), { kind: 'loop', required: 'tools:loop', now: NOW, ...live });
    assert.deepEqual(s({ ottisSessionId: OTTIS._id, session: null }), { ok: false, reason: 'binding', why: 'missing' });
    assert.deepEqual(s({ ottisSessionId: OTTIS._id, session: { ...BUILDER, trust: 'external' } }), { ok: false, reason: 'binding', why: 'trust' });
    assert.deepEqual(s({ ottisSessionId: BUILDER._id, session: BUILDER }), { ok: false, reason: 'binding', why: 'ottis' });
    assert.deepEqual(s({ session: BUILDER }), { ok: false, reason: 'binding', why: 'settings' });
    assert.deepEqual(l({ ottisSessionId: OTTIS._id, session: null }), { ok: false, reason: 'binding', why: 'missing' });
    assert.deepEqual(l({ ottisSessionId: OTTIS._id, session: { ...OTTIS, kind: 'claude-code' } }), { ok: false, reason: 'binding', why: 'kind' });
    assert.deepEqual(l({ ottisSessionId: 'session:fake-renamed', session: OTTIS }), { ok: false, reason: 'binding', why: 'id' });
    // The token itself is checked first: a revoked token is 'revoked', whatever its binding.
    assert.deepEqual(checkToolsToken({ ...session, enabled: false }, owner(), { kind: 'session', required: 'tools:relay', now: NOW }), { ok: false, reason: 'revoked' });
  });

  test('revoked (by its owner, a superadmin or the kill switch) and expired, for every kind', () => {
    for (const kind of KINDS) {
      const scope = ALLOWED[kind][0];
      assert.deepEqual(verify(record(kind, [scope], { enabled: false }), owner(), scope), { ok: false, reason: 'revoked' }, kind);
      assert.deepEqual(verify(record(kind, [scope], { expiresAt: new Date(NOW) }), owner(), scope), { ok: false, reason: 'expired' }, kind);
      assert.deepEqual(verify(record(kind, [scope], { expiresAt: '2099-01-01T00:00:00Z' }), owner(), scope), { ok: false, reason: 'expired' }, `${kind}: not a date`);
// Revoked wins over expired.
      assert.deepEqual(verify(record(kind, [scope], { enabled: false, expiresAt: new Date(NOW - 1) }), owner(), scope), { ok: false, reason: 'revoked' }, kind);
    }
  });

  test('loop and session tokens must carry an expiry; a personal or agent one without it never expires (stage G)', () => {
    assert.deepEqual(verify(record('loop', ['tools:loop'], { expiresAt: null }), owner(), 'tools:loop'), { ok: false, reason: 'expired' });
    assert.deepEqual(verify(record('session', ['tools:relay'], { expiresAt: null }), owner(), 'tools:relay'), { ok: false, reason: 'expired' });
    assert.equal(verify(record('personal', ['policy:read'], { expiresAt: null }), owner(), 'policy:read').ok, true);
    assert.deepEqual(verify(record('agent', ['policy:read'], { expiresAt: undefined }), owner(), 'policy:read'), { ok: false, reason: 'expired' });
  });

  test("the owner at every use, for the tools' kinds: deleted, banned, demoted, unenrolled, or not the token's owner", () => {
    for (const [kind, scope] of [['loop', 'tools:loop'], ['session', 'tools:relay']]) {
      const check = (o) => verify(record(kind, [scope]), o, scope);
      assert.equal(check(owner()).ok, true, kind);
      for (const o of [null, owner({ banned: true }), owner({ banned: true, banExpires: new Date(NOW + 1000) }), owner({ role: 'admin' }), owner({ role: 'user' }), owner({ twoFactorEnabled: false }), owner({ id: 'u2' }), owner({ id: undefined })]) {
        assert.deepEqual(check(o), { ok: false, reason: 'owner' }, `${kind} ${JSON.stringify(o)}`);
      }
      assert.equal(check(owner({ banned: true, banExpires: new Date(NOW - 1000) })).ok, true, 'a ban that ran out');
    }
  });

  test('stored permissions and metadata are read as Better Auth or Mongo give them (object or JSON string)', () => {
    const r = record('session', [], { permissions: { tools: ['relay'] }, metadata: { sessionId: BUILDER._id } });
    assert.equal(verify(r, owner(), 'tools:relay').ok, true);
    assert.deepEqual(verify(record('session', [], { permissions: 'not json' }), owner(), 'tools:relay'), { ok: false, reason: 'owner' });
    assert.deepEqual(verify(record('session', [], { permissions: '{}' }), owner(), 'tools:relay'), { ok: false, reason: 'owner' });
  });
});

describe('bindings', () => {
  const token = record('session', ['tools:ask-carlos']);
  const live = (over = {}) => ({ ottisSessionId: OTTIS._id, session: BUILDER, ...over });

  test('a session token: the live sessions document exists, has its id, a bindable kind and trust internal-session', () => {
    assert.deepEqual(checkSessionBinding(token, live()), { ok: true, sessionId: BUILDER._id });
    assert.deepEqual(checkSessionBinding(token, live({ session: { ...BUILDER, kind: 'agent' } })), { ok: true, sessionId: BUILDER._id });
    assert.deepEqual(checkSessionBinding(token, live({ session: null })), { ok: false, why: 'missing' });
    assert.deepEqual(checkSessionBinding(token, live({ session: undefined })), { ok: false, why: 'missing' });
    assert.deepEqual(checkSessionBinding(token, live({ session: { ...BUILDER, _id: 'session:fake-other' } })), { ok: false, why: 'id' });
    assert.deepEqual(checkSessionBinding(token, live({ session: { ...BUILDER, trust: 'external' } })), { ok: false, why: 'trust' });
    assert.deepEqual(checkSessionBinding(token, live({ session: { ...BUILDER, trust: undefined } })), { ok: false, why: 'trust' });
    assert.deepEqual(checkSessionBinding(token, live({ session: { ...BUILDER, kind: 'ottis' } })), { ok: false, why: 'kind' });
  });

  test("a session token is never bound to Ottis's own session, and Ottis's session must be known", () => {
    const onOttis = record('session', ['tools:relay'], { metadata: { sessionId: OTTIS._id } });
    assert.deepEqual(checkSessionBinding(onOttis, live({ session: { ...OTTIS, kind: 'claude-code' } })), { ok: false, why: 'ottis' });
    assert.deepEqual(checkSessionBinding(token, live({ ottisSessionId: BUILDER._id })), { ok: false, why: 'ottis' });
    // Without a valid settings.ottis.sessionId, nothing binds (fails closed).
    for (const ottisSessionId of [undefined, null, '', 'ottis', { $ne: null }]) assert.deepEqual(checkSessionBinding(token, live({ ottisSessionId })), { ok: false, why: 'settings' }, String(ottisSessionId));
    assert.deepEqual(checkSessionBinding(token), { ok: false, why: 'settings' });
  });

  test('a session token without a valid binding, or another kind of token, is refused', () => {
    assert.deepEqual(checkSessionBinding({ ...token, metadata: null }, live()), { ok: false, why: 'no-binding' });
    assert.deepEqual(checkSessionBinding({ ...token, metadata: '{"sessionId":"session:Fake Builder"}' }, live()), { ok: false, why: 'no-binding' });
    assert.deepEqual(checkSessionBinding({ ...token, metadata: { sessionId: { $ne: null } } }, live()), { ok: false, why: 'no-binding' });
    assert.deepEqual(checkSessionBinding(record('loop', ['tools:loop'], { metadata: { sessionId: BUILDER._id } }), live()), { ok: false, why: 'token-kind' });
    assert.deepEqual(checkSessionBinding(record('agent', ['policy:read'], { metadata: { sessionId: BUILDER._id } }), live()), { ok: false, why: 'token-kind' });
    assert.deepEqual(checkSessionBinding(null, live()), { ok: false, why: 'token-kind' });
  });

  test("a loop token: bound to Ottis's own session as the settings say now, and that document exists with kind ottis", () => {
    const loop = record('loop', ['tools:loop']);
    const ok = { ottisSessionId: OTTIS._id, session: OTTIS };
    assert.deepEqual(checkLoopBinding(loop, ok), { ok: true, sessionId: OTTIS._id });
    assert.deepEqual(checkLoopBinding(loop, { ...ok, ottisSessionId: 'session:fake-renamed' }), { ok: false, why: 'id' });
    assert.deepEqual(checkLoopBinding(loop, { ...ok, ottisSessionId: undefined }), { ok: false, why: 'settings' });
    assert.deepEqual(checkLoopBinding(loop, { ...ok, session: null }), { ok: false, why: 'missing' });
    assert.deepEqual(checkLoopBinding(loop, { ...ok, session: { ...OTTIS, _id: 'session:fake-other' } }), { ok: false, why: 'id' });
    assert.deepEqual(checkLoopBinding(loop, { ...ok, session: { ...OTTIS, kind: 'claude-code' } }), { ok: false, why: 'kind' });
    assert.deepEqual(checkLoopBinding(loop), { ok: false, why: 'settings' });
    assert.deepEqual(checkLoopBinding({ ...loop, metadata: null }, ok), { ok: false, why: 'no-binding' });
    assert.deepEqual(checkLoopBinding(token, ok), { ok: false, why: 'token-kind' });
  });
});

describe('active loop tokens and the expiry alert (14 days, decision 9/12)', () => {
  const loop = (id, days, over = {}) => ({ id, configId: 'loop', enabled: true, expiresAt: new Date(NOW + days * DAY), ...over });

  test('isActive agrees with verification: enabled, not expired, and a loop or session token needs an expiry', () => {
    assert.equal(isActive(loop('a', 1), NOW), true);
    assert.equal(isActive(loop('a', 1, { enabled: false }), NOW), false);
    assert.equal(isActive(loop('a', 0), NOW), false);
    assert.equal(isActive(loop('a', 0, { expiresAt: null }), NOW), false, 'a loop token without an expiry is not active');
    assert.equal(isActive(loop('a', 0, { configId: 'session', expiresAt: null }), NOW), false);
    assert.equal(isActive(loop('a', 0, { configId: 'personal', expiresAt: null }), NOW), true);
    assert.equal(isActive(loop('a', 1, { configId: 'default' }), NOW), false);
    assert.equal(isActive(null, NOW), false);
    // The same answer as the verification of each kind.
    for (const kind of KINDS) {
      for (const expiresAt of [null, new Date(NOW - 1), new Date(NOW + DAY)]) {
        const rec = record(kind, [ALLOWED[kind][0]], { expiresAt });
        assert.equal(isActive(rec, NOW), verify(rec, owner(), ALLOWED[kind][0]).ok, `${kind} ${expiresAt}`);
      }
    }
  });

  test('expiringLoopTokens: enabled loop tokens expiring within 14 days, not yet expired', () => {
    const records = [
      loop('in-15-days', 15),
      loop('in-14-days', 14),
      loop('in-1-day', 1),
      loop('in-an-hour', 1 / 24),
      loop('expired', -1),
      loop('revoked', 3, { enabled: false }),
      { ...loop('session', 3), configId: 'session' },
      { ...loop('agent', 3), configId: 'agent' },
      loop('no-expiry', 0, { expiresAt: null }),
      null,
    ];
    const found = expiringLoopTokens(records, NOW);
    assert.deepEqual(
      found.map((f) => [f.id, f.daysLeft]),
      [
        ['in-14-days', 14],
        ['in-1-day', 1],
        ['in-an-hour', 1],
      ],
    );
    assert.ok(found.every((f) => f.expiresAt instanceof Date));
    assert.deepEqual(expiringLoopTokens(records, NOW, 30).map((f) => f.id), ['in-15-days', 'in-14-days', 'in-1-day', 'in-an-hour']);
    assert.deepEqual(expiringLoopTokens(undefined, NOW), []);
  });
});

describe("the panel's declarations match the module", () => {
  test('every union in panel/types/ottis-core.d.ts lists exactly the module values', () => {
    const dts = readFileSync(new URL('../../panel/types/ottis-core.d.ts', import.meta.url), 'utf8');
    const block = dts.slice(dts.indexOf("declare module 'ottis/auth/tokens'"));
    const union = (name) => {
      const m = new RegExp(`export type ${name} =([^;]+);`).exec(block);
      assert.ok(m, name);
      return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]).sort();
    };
    assert.deepEqual(union('Role'), [...ROLES].sort());
    assert.deepEqual(union('ApiScope'), [...API_SCOPES].sort());
    assert.deepEqual(union('ToolsScope'), [...TOOLS_SCOPES].sort());
    assert.deepEqual(union('Scope'), [...GRANTABLE_SCOPES].sort());
    assert.deepEqual(union('Permission'), [...PERMISSIONS].sort());
    assert.deepEqual(union('TokenKind'), Object.keys(TOKEN_KINDS).sort());
    assert.deepEqual(union('ApiTokenKind'), [...API_KINDS].sort());
    assert.deepEqual(union('ToolsTokenKind'), [...TOOLS_KINDS].sort());
  });
});
