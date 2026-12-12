// ottistools_state (docs/phase-2b.md §7, §14): the service's one state document, `_id: 'state'`, which the tools only read.
// Any failure to read reads as "no": fail closed.
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };

export const STATE_COLLECTION: string = list.tools.state;

interface StateDoc {
  _id: string;
  running?: unknown;
  liveSendsApprovedAt?: unknown;
}

/** The Stop switch (§7): true only when `running` is exactly true; anything else reads as stopped, so every send is held. */
export async function ottisRunning(db: () => Db): Promise<boolean> {
  try {
    const doc = await db().collection<StateDoc>(STATE_COLLECTION).findOne({ _id: 'state' }, { projection: { running: 1 } });
    return doc?.running === true;
  } catch {
    return false;
  }
}

/** Whether live sends are approved: `liveSendsApprovedAt` is a valid date. */
export async function liveSendsApproved(db: () => Db): Promise<boolean> {
  try {
    const doc = await db().collection<StateDoc>(STATE_COLLECTION).findOne({ _id: 'state' }, { projection: { liveSendsApprovedAt: 1 } });
    const at = doc?.liveSendsApprovedAt;
    return at instanceof Date && !Number.isNaN(at.getTime());
  } catch {
    return false;
  }
}
