// The Stop switch (docs/phase-2b.md §7): ottistools_state.running. Off, sends are held and
// approvals unused; anything but exactly true reads as stopped.
// Setting it is critical, audited and alerted. Any superadmin may turn it off; only the owner user
// may turn it on. The panel only updates the document, so a missing one stays missing and is
// reported.
import type { Db } from 'mongodb';
import { audit } from './audit.ts';
import { raiseAlert } from './alerts.ts';
import { isCarlos } from './carlos.ts';
import { TOOLS_COLLECTIONS } from './collections.ts';

const STATE_ID = 'state';

export interface StopState {
  /** True only when the document says exactly running: true (as the tools read it). */
  running: boolean;
  /** False when the document is missing. */
  present: boolean;
  at: string | null;
  by: string | null;
}

type StateDoc = { _id: string; running?: unknown; at?: unknown; by?: unknown };

export async function readStopSwitch(db: Db): Promise<StopState> {
  const doc = await db.collection<StateDoc>(TOOLS_COLLECTIONS.state).findOne({ _id: STATE_ID }, { projection: { running: 1, at: 1, by: 1 } });
  return {
    running: doc?.running === true,
    present: doc !== null,
    at: doc?.at instanceof Date ? doc.at.toISOString() : null,
    by: typeof doc?.by === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(doc.by) ? doc.by : null,
  };
}

/**
 * Sets the switch (the caller checked permission and step-up), audited and alerted; on again
 * only by the owner user, read fresh ('denied' otherwise).
 */
export async function setRunning(db: Db, who: { userId: string; role: string }, running: boolean, now: Date = new Date()): Promise<'set' | 'missing' | 'denied'> {
  if (running && !(await isCarlos(db, who.userId, now))) {
    await audit(db, { type: 'access.denied', outcome: 'denied', actor: who, meta: { what: 'action:ottis:start' } });
    return 'denied';
  }
  const coll = db.collection<StateDoc>(TOOLS_COLLECTIONS.state);
  const before = await coll.findOne({ _id: STATE_ID }, { projection: { running: 1 } });
  const r = await coll.updateOne({ _id: STATE_ID }, { $set: { running, at: now, by: who.userId } });
  if (r.matchedCount !== 1) {
    await audit(db, { type: 'ottis.stop-switch', outcome: 'failed', actor: who, target: { kind: 'state', id: STATE_ID }, meta: { running, why: 'missing' } });
    return 'missing';
  }
  await audit(db, { type: 'ottis.stop-switch', outcome: 'ok', actor: who, target: { kind: 'state', id: STATE_ID }, meta: { running, was: before?.running === true } });
  await raiseAlert(db, 'ottis.stop-switch', { userId: who.userId, kind: running ? 'running' : 'stopped' });
  return 'set';
}
