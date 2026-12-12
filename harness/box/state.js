// The box client's shared state in Mongo, box_state (docs/phase-2b.md §8, §14), shared by the loop and the tools service.
// 'slot:ottis' {holder, callId, until}: the one call in flight; 'health': box faults in a row and the pause.
// Writes need only find, insert and update (the ottis_loop role) and pass migration 0007's validator; nothing is removed.

export const SLOT_ID = 'slot:ottis';
export const HEALTH_ID = 'health';

/** @typedef {'failures' | 'auth'} PauseCause */

/** Mongo's duplicate key: an upsert found its _id taken. */
const DUPLICATE_KEY = 11000;
/** @type {Readonly<Record<PauseCause, string>>} */
const ALERT_AT = Object.freeze({ failures: 'failuresAlertAt', auth: 'authAlertAt' });

/**
 * The slice of a mongodb Collection this module uses.
 * @typedef {object} BoxStateCollection
 * @property {(filter: object, options?: object) => Promise<any>} findOne
 * @property {(filter: object, update: object, options: object) => Promise<any>} findOneAndUpdate
 * @property {(filter: object, update: object, options?: object) => Promise<any>} updateOne
 */

/** @param {unknown} v */
const count = (v) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : 0);
/** @param {unknown} err */
const isDuplicate = (err) => /** @type {{ code?: unknown }} */ (err)?.code === DUPLICATE_KEY;

/**
 * @param {BoxStateCollection} col
 * @param {object} [options]  e.g. {maxTimeMS} inside the leased section
 * @returns {Promise<{ failures: number, paused: boolean, cause: PauseCause | null }>}
 */
export async function readHealth(col, options) {
  const doc = await col.findOne({ _id: HEALTH_ID }, options);
  const paused = doc?.paused === true;
  return { failures: count(doc?.failures), paused, cause: paused ? (doc?.cause === 'auth' ? 'auth' : 'failures') : null };
}

/**
 * Takes the slot if it is free, expired, or already this callId's (a retried take is harmless); one operation.
 * @param {BoxStateCollection} col
 * @param {{ holder: string, callId: string, now: Date, until: Date }} lease
 * @returns {Promise<boolean>} taken by this callId
 */
export async function takeSlot(col, { holder, callId, now, until }) {
  try {
    const doc = await col.findOneAndUpdate(
      { _id: SLOT_ID, $or: [{ callId: null }, { until: null }, { until: { $lte: now } }, { callId }] },
      { $set: { holder, callId, until } },
      { upsert: true, returnDocument: 'after' },
    );
    return doc?.callId === callId;
  } catch (err) {
    if (isDuplicate(err)) return false;
    throw err;
  }
}

/**
 * Frees the slot, only if this callId still holds it.
 * @param {BoxStateCollection} col
 * @param {string} callId
 */
export async function releaseSlot(col, callId) {
  await col.updateOne({ _id: SLOT_ID, callId }, { $set: { holder: null, callId: null, until: null } });
}

/**
 * Counts one box fault in a row.
 * @param {BoxStateCollection} col
 * @param {{ now: Date, reason: string }} f
 * @returns {Promise<number>} the faults in a row, this one included
 */
export async function recordFailure(col, { now, reason }) {
  const doc = await col.findOneAndUpdate(
    { _id: HEALTH_ID },
    { $inc: { failures: 1 }, $set: { lastFailureAt: now, lastFailure: reason } },
    { upsert: true, returnDocument: 'after' },
  );
  return count(doc?.failures);
}

/**
 * A success ends the run of faults, but not while paused: only a probe lifts a pause.
 * @param {BoxStateCollection} col
 * @param {Date} now
 */
export async function recordSuccess(col, now) {
  await col.updateOne({ _id: HEALTH_ID, failures: { $gt: 0 }, paused: { $ne: true } }, { $set: { failures: 0, lastOkAt: now } });
}

/**
 * Pauses the box for a cause.
 * @param {BoxStateCollection} col
 * @param {Date} now
 * @param {PauseCause} cause
 * @returns {Promise<boolean>} true for the one client that paused it
 */
export async function pause(col, now, cause) {
  try {
    const doc = await col.findOneAndUpdate(
      { _id: HEALTH_ID, paused: { $ne: true } },
      { $set: { paused: true, cause, pausedAt: now, probeAt: now, pauseAlerted: false } },
      { upsert: true, returnDocument: 'after' },
    );
    return doc != null;
  } catch (err) {
    if (isDuplicate(err)) return false; // already paused
    throw err;
  }
}

/**
 * Claims the right to raise box.paused: at most once an hour per cause, across clients.
 * @param {BoxStateCollection} col
 * @param {{ cause: PauseCause, now: Date, before: Date }} a  claimed when the last alert for the cause was at or before `before`
 * @returns {Promise<boolean>}
 */
export async function claimPauseAlert(col, { cause, now, before }) {
  const field = ALERT_AT[cause];
  const doc = await col.findOneAndUpdate(
    { _id: HEALTH_ID, paused: true, cause, $or: [{ [field]: null }, { [field]: { $lte: before } }] },
    { $set: { [field]: now, pauseAlerted: true } },
    { returnDocument: 'after' },
  );
  return doc != null;
}

/**
 * Claims the next probe while paused: at most one per interval across every client.
 * @param {BoxStateCollection} col
 * @param {{ now: Date, before: Date }} p  claimed when the last probe was at or before `before`
 * @returns {Promise<boolean>}
 */
export async function claimProbe(col, { now, before }) {
  const doc = await col.findOneAndUpdate(
    { _id: HEALTH_ID, paused: true, $or: [{ probeAt: null }, { probeAt: { $lte: before } }] },
    { $set: { probeAt: now } },
    { returnDocument: 'after' },
  );
  return doc != null;
}

/**
 * A failed probe: noted, never counted.
 * @param {BoxStateCollection} col
 * @param {Date} now
 */
export async function noteProbeFailure(col, now) {
  await col.updateOne({ _id: HEALTH_ID }, { $set: { lastFailureAt: now, lastFailure: 'probe' } });
}

/**
 * Lifts the pause after a good probe.
 * @param {BoxStateCollection} col
 * @param {Date} now
 * @returns {Promise<{ resumed: boolean, alerted: boolean }>} resumed: this client lifted it; alerted: box.paused was raised for it
 */
export async function resume(col, now) {
  const before = await col.findOneAndUpdate(
    { _id: HEALTH_ID, paused: true },
    { $set: { paused: false, cause: null, failures: 0, pausedAt: null, probeAt: null, pauseAlerted: false, resumedAt: now } },
    { returnDocument: 'before' },
  );
  return { resumed: before != null, alerted: before?.pauseAlerted === true };
}
