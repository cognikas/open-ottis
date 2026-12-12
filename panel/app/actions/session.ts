'use server';

// Step-up (a fresh TOTP for critical actions) and "sign out everywhere".
import { headers } from 'next/headers';
import { auth } from '../../lib/server/auth-next.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { stepUp } from '../../lib/server/stepup.ts';
import { revokeOwnSessions } from '../../lib/server/users.ts';
import { parse } from '../../lib/server/validate.ts';

export type StepUpResult = ActionResult<{ outcome: 'ok' | 'invalid' | 'reused' | 'locked' }>;

export async function stepUpAction(code: unknown): Promise<StepUpResult> {
  return runAction(async () => {
    const viewer = await requireAction(null);
    const input = parse('stepUp', { code });
    const outcome = await stepUp(auth(), await liveDb(), new Headers(await headers()), { userId: viewer.userId, role: viewer.role, sessionId: viewer.sessionId }, input.code);
    return { ok: true, outcome };
  });
}

export async function signOutEverywhereAction(): Promise<ActionResult> {
  return runAction(async () => {
    const viewer = await requireAction('sessions:revoke-own');
    await revokeOwnSessions(auth(), await liveDb(), new Headers(await headers()), { userId: viewer.userId, role: viewer.role });
    return { ok: true };
  });
}
