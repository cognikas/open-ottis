'use server';

// TOTP enrollment at first sign-in. Only for a signed-in user without TOTP.
import { headers } from 'next/headers';
import { auth } from '../../lib/server/auth-next.ts';
import { liveDb } from '../../lib/server/db.ts';
import { ActionRefused, requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult, Viewer } from '../../lib/server/guard.ts';
import { finishEnrollment, startEnrollment } from '../../lib/server/stepup.ts';
import { parse } from '../../lib/server/validate.ts';

async function unenrolled(): Promise<Viewer> {
  const viewer = await requireAction(null, { allowUnenrolled: true });
  if (viewer.twoFactorEnabled) throw new ActionRefused('conflict');
  return viewer;
}

type Start = { outcome: 'ok' | 'invalid' | 'locked'; secret: string | null; uri: string | null; backupCodes: string[] };
export type EnrollStart = ActionResult<Start>;

export async function startEnrollAction(password: unknown): Promise<EnrollStart> {
  return runAction<Start>(async () => {
    const viewer = await unenrolled();
    // The password check is Better Auth's; this only types and caps the input first.
    const input = parse('enrollStart', { password });
    const r = await startEnrollment(auth(), await liveDb(), new Headers(await headers()), { userId: viewer.userId, role: viewer.role, sessionId: viewer.sessionId }, input.password);
    if (!r.ok) return { ok: true, outcome: r.error, secret: null, uri: null, backupCodes: [] };
    return { ok: true, outcome: 'ok', secret: r.secret, uri: r.uri, backupCodes: r.backupCodes };
  });
}

export async function finishEnrollAction(code: unknown): Promise<ActionResult<{ outcome: 'ok' | 'invalid' | 'locked' }>> {
  return runAction(async () => {
    const viewer = await unenrolled();
    const input = parse('stepUp', { code });
    const outcome = await finishEnrollment(auth(), await liveDb(), new Headers(await headers()), { userId: viewer.userId, role: viewer.role, sessionId: viewer.sessionId }, input.code);
    return { ok: true, outcome };
  });
}
