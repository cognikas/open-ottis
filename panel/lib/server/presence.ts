// Presence (docs/phase-2b.md §7): the open talk or approvals page pings every 60 s after use; only
// the owner user's pings count, written to ottismanager_presence (TTL 1 day) at most once a
// minute. The tools read it as carlosActiveInSession.
import type { Db } from 'mongodb';
import { isCarlos } from './carlos.ts';
import { COLLECTIONS } from './collections.ts';

/** The panel writes a user's presence at most this often. */
export const PRESENCE_WRITE_MS = 60_000;
/** The page pings this often while visible. */
export const PRESENCE_PING_MS = 60_000;

/**
 * Records a ping by the owner user (the caller checked): one conditional update, else one
 * insert; true when it wrote.
 */
export async function recordPresence(db: Db, userId: string, now: Date): Promise<boolean> {
  const coll = db.collection<{ _id: string; at: Date }>(COLLECTIONS.panel.presence);
  const r = await coll.updateOne({ _id: userId, at: { $lte: new Date(now.getTime() - PRESENCE_WRITE_MS) } }, { $set: { at: now } });
  if (r.matchedCount === 1) return true;
  try {
    await coll.insertOne({ _id: userId, at: now });
    return true;
  } catch (err) {
    if ((err as { code?: unknown }).code === 11000) return false; // written within the last minute
    throw err;
  }
}

/** A ping from a signed-in user: counted (and written at most once a minute) only for the owner user, read fresh. */
export async function presencePing(db: Db, userId: string, now: Date): Promise<{ counted: boolean }> {
  if (!(await isCarlos(db, userId, now))) return { counted: false };
  await recordPresence(db, userId, now);
  return { counted: true };
}
