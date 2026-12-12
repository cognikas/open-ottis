// Panel, the owner user (docs/phase-2b.md §7): read as the tools do; the mark is written once and no Better Auth write can set, move or clear it;
// user-management actions spare the marked user; two-factor reset and removal rules. An in-memory database and Better Auth's memory adapter; fake values only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { ObjectId } from 'mongodb';
import { carlosUserId as toolsCarlosUserId } from '../../tools/events/carlos.ts';
import { carlosUserHooks } from '../../panel/lib/server/auth.ts';
import { authOptions } from '../../panel/lib/server/auth-options.ts';
import { CARLOS_FIELD, CarlosMarkRefused, carlosUserId, isCarlos, markCarlos, refuseCarlosMark } from '../../panel/lib/server/carlos.ts';
import { COLLECTIONS } from '../../panel/lib/server/collections.ts';
import { hostResetCarlos, resetTwoFactor, revokeOwnSessions, revokeSessions, setBanned, setRole } from '../../panel/lib/server/users.ts';
import { memDb } from '../tools/send-helpers.js';

const panelRequire = createRequire(new URL('../../panel/package.json', import.meta.url));
const NOW = new Date('2026-12-11T15:00:00.000Z');
const USERS = COLLECTIONS.betterAuth.user;
const ID = new ObjectId('6650a1b2c3d4e5f6a7b8c9d0');
const ID2 = new ObjectId('6650a1b2c3d4e5f6a7b8c9d1');
const superadmin = (over = {}) => ({ _id: ID, email: 'carlos@example.test', name: 'Fake Carlos', role: 'superadmin', twoFactorEnabled: true, ...over });

function withUsers(users) {
  const m = memDb();
  m.docs(USERS).push(...users);
  return m;
}

describe('the Carlos user, as the tools read him', () => {
  const cases = [
    ['nobody marked', [superadmin()], null],
    ['one marked superadmin with two-factor', [superadmin({ ottisCarlos: true })], ID.toHexString()],
    ['marked, stored under a string id', [superadmin({ _id: 'u-fake-carlos', ottisCarlos: true })], 'u-fake-carlos'],
    ['marked admin', [superadmin({ role: 'admin', ottisCarlos: true })], null],
    ['marked, no two-factor', [superadmin({ twoFactorEnabled: false, ottisCarlos: true })], null],
    ['marked, banned', [superadmin({ banned: true, ottisCarlos: true })], null],
    ['marked, a ban that ran out', [superadmin({ banned: true, banExpires: new Date(NOW.getTime() - 1000), ottisCarlos: true })], null],
    ['marked with a truthy non-true value', [superadmin({ ottisCarlos: 'yes' })], null],
    ['two marked', [superadmin({ ottisCarlos: true }), superadmin({ _id: ID2, email: 'other@example.test', ottisCarlos: true })], null],
    ['one marked, one usable superadmin unmarked', [superadmin({ ottisCarlos: true }), superadmin({ _id: ID2, email: 'other@example.test' })], ID.toHexString()],
  ];
  for (const [name, users, expected] of cases) {
    test(`${name}: panel and tools agree`, async () => {
      const m = withUsers(users);
      assert.equal(await carlosUserId(m.db, NOW), expected);
      assert.equal(await toolsCarlosUserId(m.db, NOW), expected);
    });
  }

  test('isCarlos reads him fresh: a demotion ends it at once', async () => {
    const m = withUsers([superadmin({ ottisCarlos: true })]);
    assert.equal(await isCarlos(m.db, ID.toHexString(), NOW), true);
    assert.equal(await isCarlos(m.db, ID2.toHexString(), NOW), false);
    m.docs(USERS)[0].role = 'admin';
    assert.equal(await isCarlos(m.db, ID.toHexString(), NOW), false);
  });
});

describe('the bootstrap mark', () => {
  test('marks one usable superadmin, once, and is audited by the CLI (not here)', async () => {
    const m = withUsers([superadmin(), superadmin({ _id: ID2, email: 'other@example.test' })]);
    assert.deepEqual(await markCarlos(m.db, ' Carlos@Example.test ', NOW), { ok: true, userId: ID.toHexString() });
    assert.equal(m.docs(USERS)[0][CARLOS_FIELD], true);
    assert.equal(await carlosUserId(m.db, NOW), ID.toHexString());
    // Never moved, never set twice.
    assert.deepEqual(await markCarlos(m.db, 'other@example.test', NOW), { ok: false, why: 'already-marked' });
    assert.deepEqual(await markCarlos(m.db, 'carlos@example.test', NOW), { ok: false, why: 'already-marked' });
    assert.equal(m.docs(USERS)[1][CARLOS_FIELD], undefined);
  });

  test('refuses an unknown user, an admin, one without two-factor, a banned one, and a mark of any value already there', async () => {
    assert.deepEqual(await markCarlos(withUsers([]).db, 'carlos@example.test', NOW), { ok: false, why: 'not-found' });
    assert.deepEqual(await markCarlos(withUsers([superadmin({ role: 'admin' })]).db, 'carlos@example.test', NOW), { ok: false, why: 'not-superadmin' });
    assert.deepEqual(await markCarlos(withUsers([superadmin({ twoFactorEnabled: false })]).db, 'carlos@example.test', NOW), { ok: false, why: 'no-two-factor' });
    assert.deepEqual(await markCarlos(withUsers([superadmin({ banned: true })]).db, 'carlos@example.test', NOW), { ok: false, why: 'banned' });
    const expiredBan = superadmin({ banned: true, banExpires: new Date(NOW.getTime() - 1000) });
    assert.deepEqual(await markCarlos(withUsers([expiredBan]).db, 'carlos@example.test', NOW), { ok: false, why: 'banned' });
    const falseMark = [superadmin(), superadmin({ _id: ID2, email: 'other@example.test', ottisCarlos: false })];
    assert.deepEqual(await markCarlos(withUsers(falseMark).db, 'carlos@example.test', NOW), { ok: false, why: 'already-marked' });
  });

  test('a mark written at the same time by another run: this one is taken off, two never stand', async () => {
    const m = withUsers([superadmin(), superadmin({ _id: ID2, email: 'other@example.test' })]);
    // The other run's mark lands between this run's check and its count.
    const users = m.db.collection(USERS);
    const realUpdate = users.updateOne.bind(users);
    const db = {
      collection: (name) =>
        name !== USERS
          ? m.db.collection(name)
          : {
              ...users,
              async updateOne(filter, update) {
                const r = await realUpdate(filter, update);
                if (update.$set?.[CARLOS_FIELD] === true) m.docs(USERS)[1][CARLOS_FIELD] = true;
                return r;
              },
            },
    };
    assert.deepEqual(await markCarlos(db, 'carlos@example.test', NOW), { ok: false, why: 'race' });
    assert.equal(m.docs(USERS)[0][CARLOS_FIELD], undefined);
    // The other run's mark stands alone (that run counts one and keeps it); never two.
    assert.equal(await m.db.collection(USERS).countDocuments({ [CARLOS_FIELD]: true }), 1);
    assert.equal(await carlosUserId(m.db, NOW), ID2.toHexString());
  });
});

describe('every user write through Better Auth refuses the mark', () => {
  test('refuseCarlosMark: any key that spells it, any value', () => {
    for (const data of [{ ottisCarlos: true }, { ottisCarlos: false }, { OttisCarlos: null }, { name: 'x', ottiscarlos: 1 }]) {
      assert.throws(() => refuseCarlosMark(data), CarlosMarkRefused);
    }
    for (const data of [{ name: 'x' }, { role: 'superadmin', banned: false }, {}, null, 'ottisCarlos']) refuseCarlosMark(data);
  });

  async function betterAuth() {
    const { betterAuth: create } = await import(pathToFileURL(panelRequire.resolve('better-auth')).href);
    const { memoryAdapter } = await import(pathToFileURL(panelRequire.resolve('better-auth/adapters/memory')).href);
    const tables = Object.fromEntries(Object.values(COLLECTIONS.betterAuth).map((n) => [n, []]));
    const m = memDb();
    const auth = create(
      authOptions({
        secret: 'fake-secret-for-tests-only-abcdefghijklmnopqrstuv',
        baseURL: 'http://localhost:3000',
        trustedOrigins: ['http://localhost:3000'],
        database: memoryAdapter(tables),
        databaseHooks: { user: carlosUserHooks(m.db) },
      }),
    );
    return { auth, tables, m };
  }

  test('the admin API (update-user, create-user) and the internal adapter: refused, nothing written, audited', async () => {
    const { auth, tables, m } = await betterAuth();
    const password = 'fake-password-for-tests-only';
    const boss = await auth.api.createUser({ body: { email: 'boss@example.test', password, name: 'Fake Boss', role: 'superadmin' } });
    const other = await auth.api.createUser({ body: { email: 'other@example.test', password, name: 'Fake Other', role: 'superadmin' } });
    const signIn = await auth.api.signInEmail({ body: { email: 'boss@example.test', password }, returnHeaders: true });
    const cookie = signIn.headers.get('set-cookie').split(';')[0];
    const headers = new Headers({ cookie });

    // The admin API, as a superadmin: refused before any write.
    await assert.rejects(auth.api.adminUpdateUser({ body: { userId: other.user.id, data: { ottisCarlos: true } }, headers }), (err) => err.status === 'FORBIDDEN' || err.statusCode === 403);
    await assert.rejects(auth.api.adminUpdateUser({ body: { userId: boss.user.id, data: { name: 'Fake Boss', OttisCarlos: true } }, headers }));
    // The same API still works without it.
    await auth.api.adminUpdateUser({ body: { userId: other.user.id, data: { name: 'Fake Other Renamed' } }, headers });
    // Create with the mark: refused.
    await assert.rejects(auth.api.createUser({ body: { email: 'new@example.test', password, name: 'Fake New', role: 'superadmin', data: { ottisCarlos: true } }, headers }));
    // The internal adapter, the path every route ends in.
    const ctx = await auth.$context;
    await assert.rejects(ctx.internalAdapter.updateUser(other.user.id, { ottisCarlos: true }));
    await assert.rejects(ctx.internalAdapter.updateUser(other.user.id, { ottisCarlos: false }));

    const users = tables[USERS];
    assert.equal(users.length, 2);
    assert.ok(users.every((u) => !Object.keys(u).some((k) => k.toLowerCase() === 'ottiscarlos')));
    assert.equal(users.find((u) => u.id === other.user.id)?.name, 'Fake Other Renamed');
    const denied = m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'access.denied');
    assert.equal(denied.length, 5); // each refusal above came from the hook
    assert.ok(denied.every((a) => a.meta.what === 'user:ottisCarlos'));
  });

  /** Two superadmins with two-factor, one of them marked (the mark as the bootstrap CLI writes it), and the other's admin headers. */
  async function withCarlos() {
    const env = await betterAuth();
    const password = 'fake-password-for-tests-only';
    const carlos = await env.auth.api.createUser({ body: { email: 'carlos@example.test', password, name: 'Fake Carlos', role: 'superadmin' } });
    const boss = await env.auth.api.createUser({ body: { email: 'boss@example.test', password, name: 'Fake Boss', role: 'superadmin' } });
    // Both signed in before two-factor is on (a sign-in after it waits for a code).
    const signIn = await env.auth.api.signInEmail({ body: { email: 'boss@example.test', password }, returnHeaders: true });
    const headers = new Headers({ cookie: signIn.headers.get('set-cookie').split(';')[0] });
    const his = await env.auth.api.signInEmail({ body: { email: 'carlos@example.test', password }, returnHeaders: true });
    const carlosHeaders = new Headers({ cookie: his.headers.get('set-cookie').split(';')[0] });
    const ctx = await env.auth.$context;
    for (const u of [carlos, boss]) await ctx.internalAdapter.updateUser(u.user.id, { twoFactorEnabled: true });
    // The panel's database holds the same user: Better Auth's tables here, the mark in its collection.
    env.m.docs(USERS).push({ _id: carlos.user.id, role: 'superadmin', twoFactorEnabled: true, [CARLOS_FIELD]: true }, { _id: boss.user.id, role: 'superadmin', twoFactorEnabled: true });
    return { ...env, ctx, headers, carlosHeaders, carlosId: carlos.user.id, bossId: boss.user.id, password };
  }

  test('role, ban, unban and two-factor reset on the marked user: refused for every caller, nothing changed, audited', async () => {
    const { auth, tables, m, headers, carlosId, bossId } = await withCarlos();
    const boss = { userId: bossId, role: 'superadmin' };
    const self = { userId: carlosId, role: 'superadmin' };
    for (const actor of [boss, self]) {
      assert.equal(await setRole(auth, m.db, headers, actor, carlosId, 'admin'), actor === self ? 'self' : 'carlos');
      assert.equal(await setBanned(auth, m.db, headers, actor, carlosId, true), actor === self ? 'self' : 'carlos');
      assert.equal(await setBanned(auth, m.db, headers, actor, carlosId, false), actor === self ? 'self' : 'carlos');
      assert.equal(await resetTwoFactor(auth, m.db, headers, actor, carlosId), actor === self ? 'self' : 'carlos');
    }
    // Any value of the mark counts.
    m.docs(USERS)[0][CARLOS_FIELD] = false;
    assert.equal(await resetTwoFactor(auth, m.db, headers, boss, carlosId), 'carlos');
    const u = tables[USERS].find((x) => x.id === carlosId);
    assert.deepEqual([u.role, Boolean(u.banned), u.twoFactorEnabled], ['superadmin', false, true]);
    assert.equal(tables[COLLECTIONS.betterAuth.session].filter((r) => r.userId === carlosId).length, 1, 'his session was never touched');
    const denied = m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'access.denied').map((a) => [a.actor?.userId, a.meta.what]);
    assert.deepEqual(denied, [
      [bossId, 'user:role-carlos'],
      [bossId, 'user:ban-carlos'],
      [bossId, 'user:unban-carlos'],
      [bossId, 'user:2fa-reset-carlos'],
      [bossId, 'user:2fa-reset-carlos'],
    ]);
    assert.equal(m.docs(COLLECTIONS.panel.alerts).length, 0);
  });

  test("another superadmin may end the marked user's sessions (a stolen cookie): audited, a critical alert, the mark kept", async () => {
    const { auth, tables, m, headers, carlosId, bossId } = await withCarlos();
    const sessionsOf = (id) => tables[COLLECTIONS.betterAuth.session].filter((r) => r.userId === id).length;
    assert.equal(sessionsOf(carlosId), 1);
    assert.equal(await revokeSessions(auth, m.db, headers, { userId: bossId, role: 'superadmin' }, carlosId), 'ok');
    assert.deepEqual([sessionsOf(carlosId), sessionsOf(bossId)], [0, 1]);
    assert.equal(m.docs(USERS)[0][CARLOS_FIELD], true);
    const revoked = m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'session.revoke');
    assert.deepEqual(revoked.map((a) => [a.actor.userId, a.target.id, a.meta?.carlos]), [[bossId, carlosId, true]]);
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => [a.type, a.severity, a.ids.userId, a.ids.targetUserId]), [['user.carlos-sessions-revoked', 'critical', bossId, carlosId]]);
  });

  test('his own "sign out everywhere" still works', async () => {
    const { auth, tables, m, carlosHeaders, carlosId } = await withCarlos();
    await revokeOwnSessions(auth, m.db, carlosHeaders, { userId: carlosId, role: 'superadmin' });
    assert.equal(tables[COLLECTIONS.betterAuth.session].filter((r) => r.userId === carlosId).length, 0);
    assert.equal(m.docs(USERS)[0][CARLOS_FIELD], true);
  });

  test('remove: refused for the marked user on the path every removal ends in; another user is removed', async () => {
    const { auth, tables, m, ctx, carlosId, bossId, headers } = await withCarlos();
    await assert.rejects(ctx.internalAdapter.deleteUser(carlosId), (err) => err.status === 'FORBIDDEN' || err.statusCode === 403);
    await assert.rejects(auth.api.removeUser({ body: { userId: carlosId }, headers })); // a superadmin may not remove at all
    assert.ok(tables[USERS].some((u) => u.id === carlosId));
    assert.deepEqual(
      m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'access.denied').map((a) => a.meta.what),
      ['user:remove-carlos'],
    );
    await ctx.internalAdapter.deleteUser(bossId);
    assert.ok(!tables[USERS].some((u) => u.id === bossId));
  });

  test('two-factor off by any path takes the mark off, audited and alerted; enrolling again never brings it back', async () => {
    const { m, ctx, carlosId } = await withCarlos();
    await ctx.internalAdapter.updateUser(carlosId, { name: 'Fake Carlos Renamed' }); // other writes leave it
    assert.equal(m.docs(USERS)[0][CARLOS_FIELD], true);
    await ctx.internalAdapter.updateUser(carlosId, { twoFactorEnabled: false });
    assert.equal(CARLOS_FIELD in m.docs(USERS)[0], false);
    await ctx.internalAdapter.updateUser(carlosId, { twoFactorEnabled: true });
    assert.equal(CARLOS_FIELD in m.docs(USERS)[0], false);
    assert.equal(await carlosUserId(m.db, NOW), null);
    const unmarked = m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'user.carlos');
    assert.deepEqual(unmarked.map((a) => [a.target.id, a.meta.unmarked, a.meta.why]), [[carlosId, true, 'two-factor-off']]);
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => [a.type, a.severity, a.ids.kind]), [['user.2fa-reset', 'critical', 'carlos-unmarked']]);
  });

  test("another superadmin's two-factor reset is allowed, and raises a critical alert", async () => {
    const { auth, tables, m, headers, carlosId, bossId, password } = await withCarlos();
    const third = await auth.api.createUser({ body: { email: 'third@example.test', password, name: 'Fake Third', role: 'superadmin' } });
    const admin = await auth.api.createUser({ body: { email: 'admin@example.test', password, name: 'Fake Admin', role: 'admin' } });
    m.docs(USERS).push({ _id: third.user.id, role: 'superadmin' }, { _id: admin.user.id, role: 'admin' });
    assert.equal(await resetTwoFactor(auth, m.db, headers, { userId: bossId, role: 'superadmin' }, third.user.id), 'ok');
    assert.equal(await resetTwoFactor(auth, m.db, headers, { userId: bossId, role: 'superadmin' }, admin.user.id), 'ok');
    assert.equal(tables[USERS].find((u) => u.id === third.user.id).twoFactorEnabled, false);
    // An admin's reset is audited, not alerted; the owner user is untouched.
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => [a.type, a.severity, a.ids.kind, a.ids.targetUserId]), [['user.2fa-reset', 'critical', 'reset', third.user.id]]);
    assert.equal(m.docs(USERS).find((u) => u._id === carlosId)[CARLOS_FIELD], true);
  });

  test('the host reset (bootstrap --carlos-reset): unmarked first, then two-factor, sessions and tokens; audited and alerted', async () => {
    const { auth, tables, m, ctx, carlosId, bossId } = await withCarlos();
    assert.equal(tables[COLLECTIONS.betterAuth.session].filter((r) => r.userId === carlosId).length, 1);
    await ctx.adapter.create({ model: 'twoFactor', data: { userId: carlosId, secret: 'fake-secret', backupCodes: 'fake-codes' } });
    assert.equal(await hostResetCarlos(auth, m.db, bossId), 'not-marked');
    assert.equal(await hostResetCarlos(auth, m.db, 'u-fake-nobody'), 'not-found');
    assert.equal(await hostResetCarlos(auth, m.db, carlosId), 'ok');
    assert.equal(CARLOS_FIELD in m.docs(USERS)[0], false);
    assert.equal(tables[USERS].find((u) => u.id === carlosId).twoFactorEnabled, false);
    assert.equal(tables[COLLECTIONS.betterAuth.twoFactor].filter((r) => r.userId === carlosId).length, 0);
    assert.equal(tables[COLLECTIONS.betterAuth.session].filter((r) => r.userId === carlosId).length, 0);
    const types = m.docs(COLLECTIONS.panel.audit).map((a) => [a.type, a.actor?.userId ?? null, a.meta?.why ?? a.meta?.via ?? null]);
    assert.deepEqual(types.filter(([t]) => t !== 'token.revoke'), [
      ['user.carlos', 'cli:bootstrap', 'host-reset'],
      ['auth.2fa.reset', 'cli:bootstrap', 'host'],
    ]);
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => [a.type, a.ids.kind]), [['user.2fa-reset', 'host-reset']]);
    // He enrolls again: still unmarked, until the CLI's --carlos step.
    await ctx.internalAdapter.updateUser(carlosId, { twoFactorEnabled: true });
    assert.equal(await carlosUserId(m.db, NOW), null);
  });
});
