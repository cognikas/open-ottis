// Counters in ottistools_ratelimit (docs/phase-2b.md §2, §3): one document per key and window, raised with one atomic upsert,
// so a restart does not reset a limit and concurrent calls cannot pass one. A TTL index removes old windows.
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };

export const RATE_COLLECTION: string = list.tools.rateLimit;
export const MINUTE_MS = 60_000;

export interface Count {
  /** The count in this window, this call included. */
  n: number;
  /** Milliseconds until the window ends. */
  resetMs: number;
}

/** Counts one hit on `key` in the current fixed window of `windowMs` (a divisor of a day). */
export async function countHit(db: Db, key: string, nowMs: number, windowMs = MINUTE_MS): Promise<Count> {
  const start = Math.floor(nowMs / windowMs) * windowMs;
  const _id = `${key}:${new Date(start).toISOString()}`;
  const coll = db.collection<{ _id: string; at: Date; n: number }>(RATE_COLLECTION);
  const hit = () => coll.findOneAndUpdate({ _id }, { $inc: { n: 1 }, $setOnInsert: { at: new Date(start) } }, { upsert: true, returnDocument: 'after', projection: { n: 1 } });
  let doc;
  try {
    doc = await hit();
  } catch (err) {
    // Two first hits raced on the insert: the other one created the window; count again.
    if ((err as { code?: unknown }).code !== 11000) throw err;
    doc = await hit();
  }
  if (!doc || !Number.isSafeInteger(doc.n)) throw new Error('rate limit: no count');
  return { n: doc.n, resetMs: start + windowMs - nowMs };
}

// Once-only markers in the same collection: checked first, written only after what they mark has happened,
// so a failure before the marker means a retry, not a loss.

/** True when `key` was marked. */
export async function isMarked(db: Db, key: string): Promise<boolean> {
  return (await db.collection<{ _id: string }>(RATE_COLLECTION).findOne({ _id: `once:${key}` }, { projection: { _id: 1 } })) !== null;
}

/** Marks `key` until `until`. Marking twice is not an error. */
export async function mark(db: Db, key: string, until: Date): Promise<void> {
  try {
    await db.collection<{ _id: string; at: Date }>(RATE_COLLECTION).insertOne({ _id: `once:${key}`, at: until });
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err;
  }
}
