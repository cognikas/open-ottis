// Panel: roles, permissions, token scopes and the server-side authorize decision (A01).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLE_PERMISSIONS,
  GRANTABLE_SCOPES,
  NEVER_GRANTABLE,
  RESERVED_SCOPES,
  CRITICAL_ACTIONS,
  SESSION_TTL_MS,
  STEP_UP_MAX_AGE_MS,
  authorize,
  roleHas,
  scopesAllowed,
  scopesToStatements,
  statementsToScopes,
  stepUpFresh,
} from '../../panel/lib/server/access.ts';

const NOW = Date.parse('2026-12-05T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const facts = (over = {}) => ({
  userId: 'u1',
  role: 'admin',
  banned: false,
  twoFactorEnabled: true,
  sessionCreatedAt: new Date(NOW - 10 * 60 * 1000),
  sessionExpiresAt: new Date(NOW + HOUR),
  ...over,
});

describe('roles and permissions', () => {
  test('admin is a subset of superadmin', () => {
    for (const p of ROLE_PERMISSIONS.admin) assert.ok(ROLE_PERMISSIONS.superadmin.includes(p), p);
  });

  test('only superadmin manages users, reveals numbers, kills agent tokens, sees security events and holds the tools scopes', () => {
    for (const p of ['users:manage', 'phone:reveal', 'tokens:kill-switch', 'security:view', 'tokens:revoke-any', 'rules:approve', 'tools:loop', 'tools:ask-carlos', 'tools:relay']) {
      assert.equal(roleHas('admin', p), false, p);
      assert.equal(roleHas('superadmin', p), true, p);
    }
  });

  test('unknown roles have nothing (deny by default)', () => {
    for (const role of ['user', 'Admin', '', null, undefined, 'superadmin ']) assert.equal(roleHas(role, 'policy:read'), false, String(role));
  });

  test('critical actions and lifetimes are as Carlos decided (5/12; approving a proposal 8/12; talk and the Stop switch, 2B)', () => {
    // Approving a proposal takes a code of its own for each approval (stepup.ts verifyApprovalCode), not the 10-minute step-up.
    assert.deepEqual([...CRITICAL_ACTIONS].sort(), ['ottis:stop', 'phone:reveal', 'talk:send', 'tokens:create', 'tokens:kill-switch', 'users:manage']);
    assert.equal(SESSION_TTL_MS.admin, 8 * HOUR);
    assert.equal(SESSION_TTL_MS.superadmin, HOUR);
    assert.equal(STEP_UP_MAX_AGE_MS, 10 * 60 * 1000);
  });

  test('grantable, reserved and never-grantable scopes do not overlap', () => {
    // rules:propose and the tools:* scopes are grantable, the tools:* ones on their own kinds (docs/phase-2.md §4; docs/phase-2b.md §3).
    assert.deepEqual([...GRANTABLE_SCOPES].sort(), ['alerts:subscribe', 'engine:ask', 'policy:read', 'rules:propose', 'tools:ask-carlos', 'tools:loop', 'tools:relay']);
    assert.deepEqual([...RESERVED_SCOPES], []);
    for (const s of NEVER_GRANTABLE) assert.ok(!GRANTABLE_SCOPES.includes(s) && !RESERVED_SCOPES.includes(s), s);
    for (const s of ['users:manage', 'rules:approve', 'phone:reveal', 'tokens:own', 'tokens:kill-switch']) assert.ok(NEVER_GRANTABLE.includes(s), s);
  });
});

describe('scopesAllowed (at creation and at every use)', () => {
  test('grantable scopes within the role pass', () => {
    assert.deepEqual(scopesAllowed('admin', ['policy:read'], 'personal'), { ok: true });
    assert.deepEqual(scopesAllowed('superadmin', ['policy:read', 'engine:ask', 'alerts:subscribe'], 'agent'), { ok: true });
    assert.deepEqual(scopesAllowed('admin', ['rules:propose'], 'agent'), { ok: true });
    assert.deepEqual(scopesAllowed('superadmin', ['tools:loop'], 'loop'), { ok: true });
    assert.deepEqual(scopesAllowed('superadmin', ['tools:ask-carlos', 'tools:relay'], 'session'), { ok: true });
  });

  test('never-grantable, wildcard, unknown, empty and duplicate scopes are refused', () => {
    for (const s of ['users:manage', 'rules:approve', 'phone:reveal', 'tokens:own', 'policy:*', '*', 'policy', 'policy:write']) {
      for (const kind of ['personal', 'agent', 'loop', 'session']) assert.deepEqual(scopesAllowed('superadmin', [s], kind), { ok: false, why: 'not-grantable' }, `${kind} ${s}`);
    }
    for (const s of ['tools:*', 'tools', 'tools:send']) assert.deepEqual(scopesAllowed('superadmin', [s], 'loop'), { ok: false, why: 'not-grantable' }, s);
    assert.deepEqual(scopesAllowed('admin', [], 'personal'), { ok: false, why: 'no-scopes' });
    assert.deepEqual(scopesAllowed('admin', ['policy:read', 'policy:read'], 'personal'), { ok: false, why: 'duplicate-scope' });
    assert.deepEqual(scopesAllowed('admin', [{ $ne: null }], 'personal'), { ok: false, why: 'not-grantable' });
    // Without a known kind, nothing is allowed.
    for (const kind of [undefined, null, 'default', 'Loop', 'toString', '__proto__']) assert.deepEqual(scopesAllowed('superadmin', ['policy:read'], kind), { ok: false, why: 'kind' }, String(kind));
  });

  test('an owner without a valid role has no scopes (banned, deleted or demoted to nothing)', () => {
    for (const role of ['user', null, undefined, 'root']) assert.deepEqual(scopesAllowed(role, ['policy:read'], 'personal'), { ok: false, why: 'owner-role' });
  });

  test('a demotion that removes a scope makes the token unusable', () => {
    // A role table where admin lost engine:ask: the superadmin's token, checked after the demotion.
    const table = { admin: ROLE_PERMISSIONS.admin.filter((p) => p !== 'engine:ask'), superadmin: ROLE_PERMISSIONS.superadmin };
    assert.deepEqual(scopesAllowed('superadmin', ['engine:ask'], 'personal', table), { ok: true });
    assert.deepEqual(scopesAllowed('admin', ['engine:ask'], 'personal', table), { ok: false, why: 'beyond-role' });
    assert.deepEqual(scopesAllowed('admin', ['policy:read'], 'personal', table), { ok: true });
    // A superadmin demoted to admin: their loop and session tokens stop.
    assert.deepEqual(scopesAllowed('admin', ['tools:loop'], 'loop'), { ok: false, why: 'beyond-role' });
    assert.deepEqual(scopesAllowed('admin', ['tools:relay'], 'session'), { ok: false, why: 'beyond-role' });
  });

  test('scopes map to Better Auth statements and back', () => {
    const st = scopesToStatements(['policy:read', 'engine:ask', 'alerts:subscribe']);
    assert.deepEqual(st, { policy: ['read'], engine: ['ask'], alerts: ['subscribe'] });
    assert.deepEqual(statementsToScopes(st).sort(), ['alerts:subscribe', 'engine:ask', 'policy:read']);
    assert.deepEqual(statementsToScopes(null), []);
    assert.deepEqual(statementsToScopes({ policy: 'read' }), []);
  });
});

describe('authorize (every page, action and socket)', () => {
  test('no session, bad role or ban is refused', () => {
    assert.deepEqual(authorize(null, { permission: null, now: NOW }), { ok: false, reason: 'no-session' });
    assert.deepEqual(authorize(facts({ role: 'user' }), { permission: null, now: NOW }), { ok: false, reason: 'bad-role' });
    assert.deepEqual(authorize(facts({ banned: true }), { permission: null, now: NOW }), { ok: false, reason: 'banned' });
  });

  test('sessions end at 8 h for admin and 1 h for superadmin, whatever the stored expiry', () => {
    const at = (role, ageMs) => authorize(facts({ role, sessionCreatedAt: new Date(NOW - ageMs), sessionExpiresAt: new Date(NOW + 24 * HOUR) }), { permission: null, now: NOW });
    assert.equal(at('admin', 7.9 * HOUR).ok, true);
    assert.deepEqual(at('admin', 8.1 * HOUR), { ok: false, reason: 'session-too-old' });
    assert.equal(at('superadmin', 0.9 * HOUR).ok, true);
    // An admin promoted to superadmin keeps an older session no longer than 1 h.
    assert.deepEqual(at('superadmin', 1.1 * HOUR), { ok: false, reason: 'session-too-old' });
    const expired = facts({ sessionExpiresAt: new Date(NOW - 1) });
    assert.deepEqual(authorize(expired, { permission: null, now: NOW }), { ok: false, reason: 'session-too-old' });
  });

  test('without TOTP only the enrollment page is reachable', () => {
    const f = facts({ twoFactorEnabled: false });
    assert.deepEqual(authorize(f, { permission: null, now: NOW }), { ok: false, reason: 'enroll-2fa' });
    assert.deepEqual(authorize(f, { permission: 'policy:read', now: NOW }), { ok: false, reason: 'enroll-2fa' });
    assert.equal(authorize(f, { permission: null, now: NOW, allowUnenrolled: true }).ok, true);
  });

  test('permissions are checked against the current role', () => {
    assert.deepEqual(authorize(facts(), { permission: 'users:manage', now: NOW }), { ok: false, reason: 'forbidden' });
    assert.deepEqual(authorize(facts({ role: 'superadmin' }), { permission: 'users:manage', now: NOW }), { ok: true, role: 'superadmin' });
    assert.deepEqual(authorize(facts(), { permission: 'policy:read', now: NOW }), { ok: true, role: 'admin' });
  });

  test('critical actions need a TOTP from the last 10 minutes', () => {
    const sa = facts({ role: 'superadmin' });
    const opts = (stepUpAt) => ({ permission: 'phone:reveal', critical: 'phone:reveal', stepUpAt, now: NOW });
    assert.deepEqual(authorize(sa, opts(null)), { ok: false, reason: 'step-up' });
    assert.deepEqual(authorize(sa, opts(new Date(NOW - 11 * 60 * 1000))), { ok: false, reason: 'step-up' });
    assert.equal(authorize(sa, opts(new Date(NOW - 9 * 60 * 1000))).ok, true);
    // Forbidden comes before step-up: an admin is not asked for a code it could not use.
    assert.deepEqual(authorize(facts(), opts(new Date(NOW))), { ok: false, reason: 'forbidden' });
  });

  test('stepUpFresh refuses odd dates', () => {
    assert.equal(stepUpFresh(new Date('nope'), NOW), false);
    assert.equal(stepUpFresh(new Date(NOW + 60_000), NOW), false);
    assert.equal(stepUpFresh(undefined, NOW), false);
  });
});
