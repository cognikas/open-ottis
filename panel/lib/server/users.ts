// User management (screen 10, superadmin only, every change critical); Better Auth's admin plugin
// re-checks the role on each call.
// No action touches the owner-marked user, whoever asks, except ending its sessions (alerted); a
// lost authenticator is reset from the host (hostResetCarlos).
import type { Db } from 'mongodb';
import type { Auth } from './auth.ts';
import { audit } from './audit.ts';
import { raiseAlert } from './alerts.ts';
import { markedUser, unmarkCarlos } from './carlos.ts';
import { emit } from './events.ts';
import { revokeUserTokens } from './token-service.ts';
import type { Role } from './access.ts';

export interface UserView {
  id: string;
  name: string;
  email: string;
  role: string;
  banned: boolean;
  twoFactorEnabled: boolean;
  createdAt: string;
}

interface Actor {
  userId: string;
  role: Role;
}

type Raw = Record<string, unknown>;
const toView = (u: Raw): UserView => ({
  id: String(u.id),
  name: String(u.name ?? ''),
  email: String(u.email ?? ''),
  role: String(u.role ?? ''),
  banned: u.banned === true,
  twoFactorEnabled: u.twoFactorEnabled === true,
  createdAt: (u.createdAt instanceof Date ? u.createdAt : new Date(String(u.createdAt))).toISOString(),
});

export async function listUsers(auth: Auth, headers: Headers): Promise<UserView[]> {
  const r = (await auth.api.listUsers({ query: { limit: 200, sortBy: 'createdAt', sortDirection: 'asc' }, headers })) as unknown as { users: Raw[] };
  return r.users.map(toView);
}

export type UserChange = 'ok' | 'self' | 'last-superadmin' | 'not-found' | 'exists' | 'carlos';

async function activeSuperadmins(auth: Auth, headers: Headers): Promise<UserView[]> {
  return (await listUsers(auth, headers)).filter((u) => u.role === 'superadmin' && !u.banned);
}

export async function createUser(auth: Auth, db: Db, headers: Headers, actor: Actor, input: { name: string; email: string; role: Role; password: string }): Promise<UserChange> {
  const email = input.email.trim().toLowerCase();
  if ((await listUsers(auth, headers)).some((u) => u.email.toLowerCase() === email)) return 'exists';
  const r = (await auth.api.createUser({ body: { email, password: input.password, name: input.name.trim(), role: input.role }, headers })) as unknown as { user: Raw };
  await audit(db, { type: 'user.create', outcome: 'ok', actor, target: { kind: 'user', id: String(r.user.id) }, meta: { role: input.role } });
  return 'ok';
}

/** The owner user is never managed here but for its sessions: refused and audited. */
async function refuseCarlos(db: Db, actor: Actor, userId: string, what: string): Promise<boolean> {
  if (!(await markedUser(db, userId))) return false;
  await audit(db, { type: 'access.denied', outcome: 'denied', actor, target: { kind: 'user', id: userId }, meta: { what: `user:${what}-carlos` } });
  return true;
}

export async function setRole(auth: Auth, db: Db, headers: Headers, actor: Actor, userId: string, role: Role): Promise<UserChange> {
  if (userId === actor.userId) return 'self';
  if (await refuseCarlos(db, actor, userId, 'role')) return 'carlos';
  const users = await listUsers(auth, headers);
  const target = users.find((u) => u.id === userId);
  if (!target) return 'not-found';
  if (target.role === role) return 'ok';
  if (target.role === 'superadmin' && (await activeSuperadmins(auth, headers)).length <= 1) return 'last-superadmin';
  await auth.api.setRole({ body: { userId, role }, headers });
  await audit(db, { type: 'user.role', outcome: 'ok', actor, target: { kind: 'user', id: userId }, meta: { from: target.role, to: role } });
  await raiseAlert(db, 'user.role-changed', { userId: actor.userId, targetUserId: userId, role });
  emit('user.changed', { userId });
  return 'ok';
}

export async function setBanned(auth: Auth, db: Db, headers: Headers, actor: Actor, userId: string, banned: boolean): Promise<UserChange> {
  if (userId === actor.userId) return 'self';
  if (await refuseCarlos(db, actor, userId, banned ? 'ban' : 'unban')) return 'carlos';
  const users = await listUsers(auth, headers);
  const target = users.find((u) => u.id === userId);
  if (!target) return 'not-found';
  if (banned && target.role === 'superadmin' && (await activeSuperadmins(auth, headers)).length <= 1) return 'last-superadmin';
  if (banned) {
    await auth.api.banUser({ body: { userId, banReason: 'banned by a superadmin' }, headers });
    await auth.api.revokeUserSessions({ body: { userId }, headers });
  } else {
    await auth.api.unbanUser({ body: { userId }, headers });
  }
  await audit(db, { type: banned ? 'user.ban' : 'user.unban', outcome: 'ok', actor, target: { kind: 'user', id: userId } });
  emit('user.changed', { userId });
  return 'ok';
}

export async function revokeSessions(auth: Auth, db: Db, headers: Headers, actor: Actor, userId: string): Promise<UserChange> {
  // The one allowed action on the owner user; audited, with a critical alert.
  const carlos = await markedUser(db, userId);
  await auth.api.revokeUserSessions({ body: { userId }, headers });
  await audit(db, { type: 'session.revoke', outcome: 'ok', actor, target: { kind: 'user', id: userId }, ...(carlos ? { meta: { carlos: true } } : {}) });
  if (carlos) await raiseAlert(db, 'user.carlos-sessions-revoked', { userId: actor.userId, targetUserId: userId });
  emit('user.changed', { userId });
  return 'ok';
}

/** A lost authenticator: the user enrolls again at the next sign-in. */
export async function resetTwoFactor(auth: Auth, db: Db, headers: Headers, actor: Actor, userId: string): Promise<UserChange> {
  if (userId === actor.userId) return 'self';
  if (await refuseCarlos(db, actor, userId, '2fa-reset')) return 'carlos';
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.findUserById(userId);
  if (!user) return 'not-found';
  await ctx.adapter.deleteMany({ model: 'twoFactor', where: [{ field: 'userId', value: userId }] });
  await ctx.internalAdapter.updateUser(userId, { twoFactorEnabled: false });
  await auth.api.revokeUserSessions({ body: { userId }, headers });
  // Every token of the user goes too (its own audit entry, token.revoke with why "2fa-reset").
  await revokeUserTokens(auth, db, actor, userId, '2fa-reset');
  await audit(db, { type: 'auth.2fa.reset', outcome: 'ok', actor, target: { kind: 'user', id: userId } });
  // Critical alert whoever reset it: a reset precedes a takeover.
  if ((user as { role?: unknown }).role === 'superadmin') await raiseAlert(db, 'user.2fa-reset', { userId: actor.userId, targetUserId: userId, kind: 'reset' });
  emit('user.changed', { userId });
  return 'ok';
}

/**
 * The owner user lost the authenticator: from a host shell only (--carlos-reset). The mark
 * comes off FIRST, then two-factor, sessions and tokens; audited and alerted.
 */
export async function hostResetCarlos(auth: Auth, db: Db, userId: string): Promise<'ok' | 'not-found' | 'not-marked'> {
  const actor = { userId: 'cli:bootstrap' };
  const ctx = await auth.$context;
  const user = await ctx.internalAdapter.findUserById(userId);
  if (!user) return 'not-found';
  if (!(await unmarkCarlos(db, userId))) return 'not-marked';
  await audit(db, { type: 'user.carlos', outcome: 'ok', actor, target: { kind: 'user', id: userId }, meta: { unmarked: true, why: 'host-reset' } }, { required: true });
  await ctx.adapter.deleteMany({ model: 'twoFactor', where: [{ field: 'userId', value: userId }] });
  await ctx.internalAdapter.updateUser(userId, { twoFactorEnabled: false });
  await ctx.internalAdapter.deleteUserSessions(userId);
  await revokeUserTokens(auth, db, actor, userId, '2fa-reset');
  await audit(db, { type: 'auth.2fa.reset', outcome: 'ok', actor, target: { kind: 'user', id: userId }, meta: { via: 'host' } });
  await raiseAlert(db, 'user.2fa-reset', { targetUserId: userId, kind: 'host-reset' });
  emit('user.changed', { userId });
  return 'ok';
}

/** The viewer's own sessions, all of them (sessions:revoke-own). */
export async function revokeOwnSessions(auth: Auth, db: Db, headers: Headers, actor: Actor): Promise<void> {
  await auth.api.revokeSessions({ headers });
  await audit(db, { type: 'session.revoke', outcome: 'ok', actor, target: { kind: 'user', id: actor.userId }, meta: { own: true } });
  emit('user.changed', { userId: actor.userId });
}
