// The one guarded policy writer (docs/phase-2.md §7), used by the seed and by an applied proposal.
// One transaction: re-read inside it, `recheck` redoes the writer's checks, bump policy_meta (so
// concurrent writers conflict and retry), record the proposal in policy_applied. Nothing is deleted.
import { sameWrites } from '../seed/diff.js';
import { POLICY_APPLIED, POLICY_META, POLICY_VERSION_ID } from './collections.js';

/** Refusal codes: the write did not happen. */
export const REFUSALS = Object.freeze([
  'already-applied', // this proposal's write has already committed (policy_applied holds its id)
  'blocked', // recheck found a reason not to write (its codes are the detail)
  'database-changed', // the writes are no longer the expected ones, or a document appeared meanwhile
  'not-matched', // an update did not find its document as it was read
  'version-missing', // no version document: run pnpm migrate (migration 0005)
]);

/** The write did not happen; code is one of REFUSALS. No ids in the message. */
export class PolicyWriteRefused extends Error {
  constructor(code, detail) {
    super(`policy write refused: ${code}${detail ? ` (${detail})` : ''}`);
    this.name = 'PolicyWriteRefused';
    this.code = code;
    this.detail = detail ?? null;
  }
}

const TRANSACTION = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, readPreference: 'primary' };

/** Every document of the given collections, in the session's snapshot when a session is given. */
export async function readStored(db, collections, session) {
  const stored = {};
  for (const coll of collections) stored[coll] = await db.collection(coll).find({}, session ? { session } : {}).toArray();
  return stored;
}

/** The version document, or null (in the session's snapshot when a session is given). */
export async function readVersion(db, session) {
  return db.collection(POLICY_META).findOne({ _id: POLICY_VERSION_ID }, session ? { session } : {});
}

/** The applied record of a proposal ({_id, at, version}), or null (in the session's snapshot when given). */
export async function readApplied(db, proposalId, session) {
  return db.collection(POLICY_APPLIED).findOne({ _id: proposalId }, session ? { session } : {});
}

/**
 * @param {import('mongodb').MongoClient} client
 * @param {string} dbName
 * @param {{collections: string[], expected: Record<string, {id: string, filter: object, update: object, upsert: boolean}[]>,
 *   recheck: (stored: Record<string, object[]>, version: object, ctx: {applied: boolean}) => Promise<{ops: Record<string, object[]>, blockers: string[]}>,
 *   by: {kind: 'seed'} | {kind: 'proposal', id: string}, now?: string}} input
 *   expected: the writes the decision was made with; recheck: ctx.applied is true when the proposal is already in policy_applied
 * @returns {Promise<{counts: Record<string, number>, version: number}>} documents written per collection; the new version
 * @throws {PolicyWriteRefused} nothing was written
 */
export async function writePolicy(client, dbName, { collections, expected, recheck, by, now = new Date().toISOString() }) {
  if (by?.kind !== 'seed' && !(by?.kind === 'proposal' && typeof by.id === 'string')) throw new TypeError('writePolicy: by must be {kind: "seed"} or {kind: "proposal", id}');
  const db = client.db(dbName);
  const session = client.startSession();
  let out;
  try {
    await session.withTransaction(async () => {
      const counts = {};
      const stored = await readStored(db, collections, session);
      const version = await readVersion(db, session);
      if (!version || !Number.isInteger(version.n)) throw new PolicyWriteRefused('version-missing');
      const applied = by.kind === 'proposal' && (await readApplied(db, by.id, session)) !== null;
      const { ops, blockers } = await recheck(stored, version, { applied });
      // A proposal that already committed is never written again.
      if (applied || blockers.includes('already-applied')) throw new PolicyWriteRefused('already-applied');
      if (blockers.length) throw new PolicyWriteRefused('blocked', blockers.join(', '));
      if (!sameWrites(ops, expected)) throw new PolicyWriteRefused('database-changed');
      for (const [coll, list] of Object.entries(ops)) {
        counts[coll] = 0;
        for (const op of list) {
          let res;
          try {
            res = await db.collection(coll).updateOne(op.filter, op.update, { upsert: op.upsert, session });
          } catch (e) {
            // A duplicate key: a document was added after the read. Transient errors are rethrown for the retry.
            if (e?.code === 11000) throw new PolicyWriteRefused('database-changed', coll);
            throw e;
          }
          // An insert must insert; an update must find its document as it was read.
          if (op.upsert ? res.upsertedCount !== 1 : res.matchedCount !== 1) throw new PolicyWriteRefused('not-matched', coll);
          counts[coll] += 1;
        }
      }
      // The bump: matched on the number that was read, in the same transaction.
      const update = { $inc: { n: 1 }, $set: { at: now, by: by.kind === 'proposal' ? { kind: 'proposal', id: by.id } : { kind: 'seed' } } };
      const bumped = await db.collection(POLICY_META).updateOne({ _id: POLICY_VERSION_ID, n: version.n }, update, { session });
      if (bumped.matchedCount !== 1) throw new PolicyWriteRefused('not-matched', POLICY_META);
      if (by.kind === 'proposal') {
        try {
          await db.collection(POLICY_APPLIED).insertOne({ _id: by.id, at: new Date(now), version: version.n + 1 }, { session });
        } catch (e) {
          if (e?.code === 11000) throw new PolicyWriteRefused('already-applied');
          throw e;
        }
      }
      out = { counts, version: version.n + 1 };
    }, TRANSACTION);
  } finally {
    await session.endSession();
  }
  return out;
}
