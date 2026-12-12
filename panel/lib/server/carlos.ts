// "the owner in session" (docs/phase-2b.md §7): the one betterauth_user marked ottisCarlos, under the
// tools' rule (tools/events/carlos.ts; tests/panel/carlos.test.js runs both): exactly one marked
// user, a superadmin, two-factor on, not banned (an expired ban still counts). Zero or several marks mean no owner user.
// The mark is written only by the bootstrap CLI (markCarlos); Better Auth writes refuse it
// (refuseCarlosMark), user management refuses the marked user (users.ts), and turning the owner's
// two-factor off takes the mark off (auth.ts); enrolling again never restores it (only the CLI marks).
import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { ownerActive } from 'ottis/auth/tokens';
import { stepUpFresh } from './access.ts';
import type { CriticalAction } from './access.ts';
import { audit } from './audit.ts';
import { COLLECTIONS } from './collections.ts';

/** The field on betterauth_user that marks the owner user. */
export const CARLOS_FIELD = 'ottisCarlos';

type Doc = Record<string, unknown>;
const idString = (v: unknown): string => (v instanceof ObjectId ? v.toHexString() : String(v));
/** The ids a user may be stored under: Better Auth's Mongo adapter keeps an ObjectId; a string otherwise. */
const idForms = (id: string): unknown[] => (/^[0-9a-f]{24}$/.test(id) ? [new ObjectId(id), id] : [id]);

/** Whether a user, as stored, may be the owner user (the tools' rule, minus "exactly one"). */
export function carlosEligible(u: Doc, now: Date): boolean {
  const owner = { id: idString(u._id), role: u.role, banned: u.banned, banExpires: u.banExpires, twoFactorEnabled: u.twoFactorEnabled };
  return u.role === 'superadmin' && u.banned !== true && ownerActive(owner, now.getTime());
}

/** The owner user's id (a string), or null when there is not exactly one usable marked user. */
export async function carlosUserId(db: Db, now: Date): Promise<string | null> {
  const marked = await db
    .collection<Doc>(COLLECTIONS.betterAuth.user)
    .find({ [CARLOS_FIELD]: true }, { projection: { _id: 1, role: 1, banned: 1, banExpires: 1, twoFactorEnabled: 1 } })
    .limit(2)
    .toArray();
  if (marked.length !== 1) return null;
  const u = marked[0] as Doc;
  return carlosEligible(u, now) ? idString(u._id) : null;
}

/** True when this user id is the owner user now (read fresh: a demotion or a ban applies at once). */
export async function isCarlos(db: Db, userId: string, now: Date): Promise<boolean> {
  return (await carlosUserId(db, now)) === userId;
}

/** Thrown by refuseCarlosMark: a write that carries the mark is refused, whatever its value. */
export class CarlosMarkRefused extends Error {
  constructor() {
    super('the Carlos mark is set by the bootstrap CLI only');
    this.name = 'CarlosMarkRefused';
  }
}

/** Any key that spells the mark, in any case (a write never carries it, even false or null). */
const isMarkKey = (k: string): boolean => k.toLowerCase() === CARLOS_FIELD.toLowerCase();

/**
 * For Better Auth's user database hooks (create and update): refuses data that carries the
 * mark.
 */
export function refuseCarlosMark(data: unknown): void {
  if (data !== null && typeof data === 'object' && Object.keys(data).some(isMarkKey)) throw new CarlosMarkRefused();
}

export type MarkResult =
  | { ok: true; userId: string }
  | { ok: false; why: 'already-marked' | 'not-found' | 'not-superadmin' | 'no-two-factor' | 'banned' | 'race' };

/**
 * The bootstrap CLI's mark: once, on one superadmin with two-factor on, not banned; refused
 * when any user carries it. Afterwards exactly one must carry it, else it comes off (a race
 * fails closed).
 */
export async function markCarlos(db: Db, email: string, now: Date): Promise<MarkResult> {
  const users = db.collection<Doc>(COLLECTIONS.betterAuth.user);
  if ((await users.countDocuments({ [CARLOS_FIELD]: { $exists: true } })) > 0) return { ok: false, why: 'already-marked' };
  const u = await users.findOne({ email: email.trim().toLowerCase() }, { projection: { _id: 1, role: 1, banned: 1, banExpires: 1, twoFactorEnabled: 1 } });
  if (!u) return { ok: false, why: 'not-found' };
  if (u.role !== 'superadmin') return { ok: false, why: 'not-superadmin' };
  if (u.twoFactorEnabled !== true) return { ok: false, why: 'no-two-factor' };
  if (!carlosEligible(u, now)) return { ok: false, why: 'banned' };
  const set = await users.updateOne(
    { _id: u._id, role: 'superadmin', twoFactorEnabled: true, banned: { $ne: true }, [CARLOS_FIELD]: { $exists: false } } as never,
    { $set: { [CARLOS_FIELD]: true } },
  );
  if (set.modifiedCount !== 1) return { ok: false, why: 'race' };
  if ((await users.countDocuments({ [CARLOS_FIELD]: { $exists: true } })) !== 1) {
    await users.updateOne({ _id: u._id } as never, { $unset: { [CARLOS_FIELD]: '' } });
    return { ok: false, why: 'race' };
  }
  return { ok: true, userId: idString(u._id) };
}

/**
 * The bootstrap CLI's --carlos step: the mark, then its required audit entry; if that fails the
 * mark comes off ('audit').
 */
export async function markCarlosAudited(db: Db, email: string, now: Date): Promise<MarkResult | { ok: false; why: 'audit' }> {
  const r = await markCarlos(db, email, now);
  if (!r.ok) return r;
  try {
    await audit(db, { type: 'user.carlos', outcome: 'ok', actor: { userId: 'cli:bootstrap' }, target: { kind: 'user', id: r.userId }, meta: { via: 'bootstrap' } }, { required: true });
  } catch {
    await unmarkCarlos(db, r.userId);
    return { ok: false, why: 'audit' };
  }
  return r;
}

/** True when this user carries the mark, whatever its value: no user-management action touches it. */
export async function markedUser(db: Db, userId: string): Promise<boolean> {
  return (await db.collection<Doc>(COLLECTIONS.betterAuth.user).countDocuments({ _id: { $in: idForms(String(userId)) }, [CARLOS_FIELD]: { $exists: true } } as never)) > 0;
}

/** True when no user carries the mark at all (the bootstrap --carlos step was not run). */
export async function noCarlosMark(db: Db): Promise<boolean> {
  return (await db.collection<Doc>(COLLECTIONS.betterAuth.user).countDocuments({ [CARLOS_FIELD]: { $exists: true } })) === 0;
}

/** Takes the mark off this user (two-factor turned off, a host reset, a failed bootstrap audit). True when it was on. */
export async function unmarkCarlos(db: Db, userId: string): Promise<boolean> {
  const r = await db
    .collection<Doc>(COLLECTIONS.betterAuth.user)
    .updateOne({ _id: { $in: idForms(String(userId)) }, [CARLOS_FIELD]: { $exists: true } } as never, { $unset: { [CARLOS_FIELD]: '' } });
  return r.modifiedCount === 1;
}

/**
 * The check behind the owner pages and actions, without Next: the viewer must be the owner
 * user now (read fresh), else 'denied' (audited); a critical action also needs a step-up,
 * checked after.
 */
export async function carlosGate(
  db: Db,
  viewer: { userId: string; role: string; stepUpAt: Date | null },
  opts: { what: string; critical?: CriticalAction },
  now: Date = new Date(),
): Promise<'ok' | 'denied' | 'step-up'> {
  if (!(await isCarlos(db, viewer.userId, now))) {
    await audit(db, { type: 'access.denied', outcome: 'denied', actor: { userId: viewer.userId, role: viewer.role }, meta: { what: opts.what } });
    return 'denied';
  }
  if (opts.critical && !stepUpFresh(viewer.stepUpAt, now.getTime())) return 'step-up';
  return 'ok';
}
