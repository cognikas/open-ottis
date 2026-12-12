'use server';

// Users (screen 10): superadmin only; every change is critical (fresh TOTP).
import { headers } from 'next/headers';
import { auth } from '../../lib/server/auth-next.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult, Viewer } from '../../lib/server/guard.ts';
import { createUser, resetTwoFactor, revokeSessions, setBanned, setRole } from '../../lib/server/users.ts';
import type { UserChange } from '../../lib/server/users.ts';
import { parse } from '../../lib/server/validate.ts';

type Changed = { change: UserChange };
export type UserResult = ActionResult<Changed>;

async function manager(): Promise<{ viewer: Viewer; h: Headers }> {
  const viewer = await requireAction('users:manage', { critical: 'users:manage' });
  return { viewer, h: new Headers(await headers()) };
}

const actor = (v: Viewer) => ({ userId: v.userId, role: v.role });

export async function createUserAction(raw: unknown): Promise<UserResult> {
  return runAction<Changed>(async () => {
    const { viewer, h } = await manager();
    const input = parse('userCreate', raw);
    return { ok: true, change: await createUser(auth(), await liveDb(), h, actor(viewer), input) };
  });
}

export async function setRoleAction(raw: unknown): Promise<UserResult> {
  return runAction<Changed>(async () => {
    const { viewer, h } = await manager();
    const input = parse('userRole', raw);
    return { ok: true, change: await setRole(auth(), await liveDb(), h, actor(viewer), input.userId, input.role) };
  });
}

export async function setBannedAction(userId: unknown, banned: unknown): Promise<UserResult> {
  return runAction<Changed>(async () => {
    const { viewer, h } = await manager();
    const input = parse('userTarget', { userId });
    if (typeof banned !== 'boolean') return { ok: false, error: 'invalid' };
    return { ok: true, change: await setBanned(auth(), await liveDb(), h, actor(viewer), input.userId, banned) };
  });
}

export async function revokeSessionsAction(userId: unknown): Promise<UserResult> {
  return runAction<Changed>(async () => {
    const { viewer, h } = await manager();
    const input = parse('userTarget', { userId });
    return { ok: true, change: await revokeSessions(auth(), await liveDb(), h, actor(viewer), input.userId) };
  });
}

export async function resetTwoFactorAction(userId: unknown): Promise<UserResult> {
  return runAction<Changed>(async () => {
    const { viewer, h } = await manager();
    const input = parse('userTarget', { userId });
    return { ok: true, change: await resetTwoFactor(auth(), await liveDb(), h, actor(viewer), input.userId) };
  });
}
