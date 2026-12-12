// Server-side checks for every page and server action (A01: deny by default). Pages redirect;
// actions get a typed refusal.
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { authorize } from './access.ts';
import type { CriticalAction, Permission, Role, SessionFacts } from './access.ts';
import { auth } from './auth-next.ts';
import { audit } from './audit.ts';
import { COLLECTIONS } from './collections.ts';
import { DbUnavailable, liveDb } from './db.ts';

export interface Viewer {
  userId: string;
  name: string;
  email: string;
  role: Role;
  sessionId: string;
  sessionCreatedAt: Date;
  sessionExpiresAt: Date;
  twoFactorEnabled: boolean;
  stepUpAt: Date | null;
}

interface Loaded {
  facts: SessionFacts;
  viewer: Omit<Viewer, 'role'> & { role: unknown };
}

/** The signed-in user from the session cookie (no cache: a ban or revoke applies at once), or null. */
export async function loadSession(): Promise<Loaded | null> {
  const d = await liveDb();
  const h = await headers();
  let s;
  try {
    s = await auth().api.getSession({ headers: h, query: { disableCookieCache: true } });
  } catch {
    throw new DbUnavailable();
  }
  if (!s) return null;
  const user = s.user as typeof s.user & { role?: unknown; banned?: unknown; twoFactorEnabled?: unknown };
  const stepUp = await d.collection<{ _id: string; at: Date; userId: string }>(COLLECTIONS.panel.stepUp).findOne({ _id: s.session.id, userId: user.id });
  const createdAt = new Date(s.session.createdAt);
  const expiresAt = new Date(s.session.expiresAt);
  return {
    facts: {
      userId: user.id,
      role: user.role,
      banned: user.banned,
      twoFactorEnabled: user.twoFactorEnabled,
      sessionCreatedAt: createdAt,
      sessionExpiresAt: expiresAt,
    },
    viewer: {
      userId: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      sessionId: s.session.id,
      sessionCreatedAt: createdAt,
      sessionExpiresAt: expiresAt,
      twoFactorEnabled: user.twoFactorEnabled === true,
      stepUpAt: stepUp?.at instanceof Date ? stepUp.at : null,
    },
  };
}

async function denied(viewer: Loaded['viewer'], what: string): Promise<void> {
  await audit(await liveDb(), { type: 'access.denied', outcome: 'denied', actor: { userId: viewer.userId, role: String(viewer.role) }, meta: { what } });
}

/**
 * For pages: the viewer, or a redirect (sign-in, enrollment, or the denied page).
 * `permission` null: any signed-in, enrolled user.
 */
export async function requirePage(permission: Permission | null, opts: { allowUnenrolled?: boolean; what?: string } = {}): Promise<Viewer> {
  const loaded = await loadSession();
  const result = authorize(loaded?.facts ?? null, { permission, now: Date.now(), allowUnenrolled: opts.allowUnenrolled });
  if (result.ok && loaded) return { ...loaded.viewer, role: result.role };
  if (!result.ok) {
    if (result.reason === 'enroll-2fa') redirect('/enroll');
    if (result.reason === 'forbidden' && loaded) {
      await denied(loaded.viewer, opts.what ?? `page:${permission ?? 'any'}`);
      redirect('/denied');
    }
  }
  redirect('/login');
}

export type Refusal = 'signed-out' | 'denied' | 'step-up' | 'invalid' | 'unavailable' | 'conflict' | 'limit';
export type ActionResult<T = Record<never, never>> = ({ ok: true } & T) | { ok: false, error: Refusal };

export class ActionRefused extends Error {
  readonly refusal: Refusal;
  constructor(refusal: Refusal) {
    super(refusal);
    this.name = 'ActionRefused';
    this.refusal = refusal;
  }
}

/** For server actions: the viewer, or ActionRefused. Critical actions need a step-up from the last 10 minutes. */
export async function requireAction(permission: Permission | null, opts: { critical?: CriticalAction; allowUnenrolled?: boolean } = {}): Promise<Viewer> {
  const loaded = await loadSession();
  const result = authorize(loaded?.facts ?? null, {
    permission,
    critical: opts.critical,
    stepUpAt: loaded?.viewer.stepUpAt ?? null,
    now: Date.now(),
    allowUnenrolled: opts.allowUnenrolled,
  });
  if (result.ok && loaded) return { ...loaded.viewer, role: result.role };
  if (!result.ok && loaded && result.reason === 'forbidden') await denied(loaded.viewer, `action:${permission ?? 'any'}`);
  if (!result.ok && result.reason === 'step-up') throw new ActionRefused('step-up');
  if (!result.ok && result.reason === 'forbidden') throw new ActionRefused('denied');
  throw new ActionRefused('signed-out');
}

/** Runs an action body; refusals and failures become a generic result (no stack traces, A10). */
export async function runAction<T extends Record<string, unknown>>(body: () => Promise<ActionResult<T>>): Promise<ActionResult<T>> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof ActionRefused) return { ok: false, error: err.refusal };
    if (err instanceof DbUnavailable) return { ok: false, error: 'unavailable' };
    if (err instanceof Error && err.name === 'InvalidInput') return { ok: false, error: 'invalid' };
    // redirect() and notFound() throw on purpose: let Next handle them.
    if (err instanceof Error && 'digest' in err && typeof err.digest === 'string' && err.digest.startsWith('NEXT_')) throw err;
    console.error(`action failed (${err instanceof Error ? err.name : 'unknown'})`);
    return { ok: false, error: 'unavailable' };
  }
}
