// TOTP outside sign-in: enrollment, the step-up that critical actions need (a code from the last 10
// minutes) and the single-use code entered for each approval (docs/phase-1-g.md §5; docs/phase-2.md §7).
// At most 5 attempts per user in 15 minutes, each reserved atomically BEFORE the code is checked;
// the 5th failure ends every session; a success clears the counter.
import { createHash } from 'node:crypto';
import type { Db } from 'mongodb';
import type { Auth } from './auth.ts';
import { audit } from './audit.ts';
import { COLLECTIONS } from './collections.ts';
import type { Role } from './access.ts';

export const STEP_UP_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

interface Who {
  userId: string;
  role: Role | unknown;
  sessionId: string;
}

type Attempts = { _id: string; userId: string; at: Date; count: number };

/**
 * Reserves one TOTP attempt and returns its number in the window: one atomic update, so
 * concurrent attempts never share a number.
 */
export async function reserveAttempt(db: Db, userId: string, now = new Date()): Promise<number> {
  const windowStart = new Date(now.getTime() - FAILURE_WINDOW_MS);
  const fresh = { $lte: ['$at', windowStart] }; // also true when there is no document yet
  const doc = await db.collection<Attempts>(COLLECTIONS.panel.stepUp).findOneAndUpdate(
    { _id: `attempts:${userId}` },
    [
      {
        $set: {
          userId,
          count: { $cond: [fresh, 1, { $add: [{ $ifNull: ['$count', 0] }, 1] }] },
          at: { $cond: [fresh, now, '$at'] },
        },
      },
    ],
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc || typeof doc.count !== 'number') throw new Error('step-up attempt not recorded');
  return doc.count;
}

async function clearAttempts(db: Db, userId: string): Promise<void> {
  await db.collection<Attempts>(COLLECTIONS.panel.stepUp).deleteOne({ _id: `attempts:${userId}` });
}

/** A failed attempt (already reserved as number `n`): audit; the last allowed one ends every session. */
async function fail(auth: Auth, db: Db, who: Who, step: string, n: number): Promise<'invalid' | 'locked'> {
  await audit(db, { type: 'auth.stepup.failed', outcome: 'failed', actor: { userId: who.userId, role: String(who.role) }, meta: { step, attempt: n } });
  if (n < STEP_UP_FAILURES) return 'invalid';
  const ctx = await auth.$context;
  await ctx.internalAdapter.deleteUserSessions(who.userId);
  await audit(db, { type: 'session.revoke', outcome: 'ok', actor: { userId: who.userId }, target: { kind: 'user', id: who.userId }, meta: { why: 'too many TOTP failures' } });
  return 'locked';
}

/**
 * Verifies a TOTP code for the session and records the step-up; a code already used for an
 * approval is 'reused' (claimApprovalCode).
 */
export async function stepUp(auth: Auth, db: Db, headers: Headers, who: Who, code: string): Promise<'ok' | 'invalid' | 'reused' | 'locked'> {
  const n = await reserveAttempt(db, who.userId);
  if (n > STEP_UP_FAILURES) return 'locked';
  let ok = false;
  try {
    await auth.api.verifyTOTP({ body: { code }, headers });
    ok = true;
  } catch {
    ok = false;
  }
  if (!ok) return fail(auth, db, who, 'step-up', n);
  if (!(await claimApprovalCode(db, who.userId, code))) {
    const outcome = await fail(auth, db, who, 'step-up-reused', n);
    return outcome === 'locked' ? 'locked' : 'reused';
  }
  await clearAttempts(db, who.userId);
  await db.collection<{ _id: string }>(COLLECTIONS.panel.stepUp).updateOne(
    { _id: who.sessionId },
    { $set: { userId: who.userId, at: new Date() } },
    { upsert: true },
  );
  await audit(db, { type: 'auth.stepup.ok', outcome: 'ok', actor: { userId: who.userId, role: String(who.role) } });
  return 'ok';
}

/** How long a code used for an approval stays used (a TOTP code is valid for a minute or two). */
export const APPROVAL_CODE_REUSE_MS = 3 * 60 * 1000;

/**
 * Marks a code as used by this user (a hash with the user id, never the code); false when
 * already used within APPROVAL_CODE_REUSE_MS. One atomic upsert.
 */
export async function claimApprovalCode(db: Db, userId: string, code: string, now = new Date()): Promise<boolean> {
  const _id = `approval-code:${createHash('sha256').update(`${userId}\u0000${code}`).digest('hex')}`;
  const coll = db.collection<{ _id: string; userId: string; at: Date }>(COLLECTIONS.panel.stepUp);
  let before;
  try {
    before = await coll.findOneAndUpdate({ _id }, { $set: { userId, at: now } }, { upsert: true, returnDocument: 'before' });
  } catch (e) {
    // Two upserts of one new _id at once: the loser sees a duplicate key; the code is in use.
    if ((e as { code?: number })?.code === 11000) return false;
    throw e;
  }
  return !(before?.at instanceof Date && before.at.getTime() > now.getTime() - APPROVAL_CODE_REUSE_MS);
}

/**
 * The TOTP code entered for one approval (docs/phase-2.md §7): same attempt limit as the
 * step-up, single-use, and not interchangeable with the step-up.
 */
export async function verifyApprovalCode(auth: Auth, db: Db, headers: Headers, who: Who, code: string): Promise<'ok' | 'invalid' | 'reused' | 'locked'> {
  const n = await reserveAttempt(db, who.userId);
  if (n > STEP_UP_FAILURES) return 'locked';
  let ok = false;
  try {
    await auth.api.verifyTOTP({ body: { code }, headers });
    ok = true;
  } catch {
    ok = false;
  }
  if (!ok) return fail(auth, db, who, 'approval', n);
  if (!(await claimApprovalCode(db, who.userId, code))) {
    const outcome = await fail(auth, db, who, 'approval-reused', n);
    return outcome === 'locked' ? 'locked' : 'reused';
  }
  await clearAttempts(db, who.userId);
  await audit(db, { type: 'auth.stepup.ok', outcome: 'ok', actor: { userId: who.userId, role: String(who.role) }, meta: { step: 'approval' } });
  return 'ok';
}

/** The base32 secret from an otpauth:// URI (shown as text: no QR library is installed). */
export function secretFromUri(uri: string): string | null {
  try {
    const u = new URL(uri);
    const s = u.searchParams.get('secret');
    return s && /^[A-Z2-7]+=*$/i.test(s) ? s.toUpperCase() : null;
  } catch {
    return null;
  }
}

/** Starts enrollment: Better Auth checks the password and returns the secret and backup codes. */
export async function startEnrollment(
  auth: Auth,
  db: Db,
  headers: Headers,
  who: Who,
  password: string,
): Promise<{ ok: true; secret: string; uri: string; backupCodes: string[] } | { ok: false; error: 'invalid' | 'locked' }> {
  const n = await reserveAttempt(db, who.userId);
  if (n > STEP_UP_FAILURES) return { ok: false, error: 'locked' };
  let r: { totpURI: string; backupCodes: string[] };
  try {
    r = (await auth.api.enableTwoFactor({ body: { password }, headers })) as { totpURI: string; backupCodes: string[] };
  } catch {
    return { ok: false, error: await fail(auth, db, who, 'enroll-password', n) };
  }
  const secret = secretFromUri(r.totpURI);
  if (!secret) return { ok: false, error: 'invalid' };
  return { ok: true, secret, uri: r.totpURI, backupCodes: r.backupCodes };
}

/** Finishes enrollment with a first code (used up: not a step-up or approval code too). */
export async function finishEnrollment(auth: Auth, db: Db, headers: Headers, who: Who, code: string): Promise<'ok' | 'invalid' | 'locked'> {
  const n = await reserveAttempt(db, who.userId);
  if (n > STEP_UP_FAILURES) return 'locked';
  try {
    await auth.api.verifyTOTP({ body: { code }, headers });
  } catch {
    return fail(auth, db, who, 'enroll-code', n);
  }
  await claimApprovalCode(db, who.userId, code);
  await clearAttempts(db, who.userId);
  await audit(db, { type: 'auth.2fa.enroll', outcome: 'ok', actor: { userId: who.userId, role: String(who.role) } });
  return 'ok';
}
