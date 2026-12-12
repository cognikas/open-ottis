'use server';

// The Stop switch (docs/phase-2b.md §7): off by any superadmin, on again by the owner only;
// critical (step-up, ottis:stop), audited and alerted.
import { stepUpFresh } from '../../lib/server/access.ts';
import { isCarlos } from '../../lib/server/carlos.ts';
import { liveDb } from '../../lib/server/db.ts';
import { ActionRefused, requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { setRunning } from '../../lib/server/stop-switch.ts';
import { parse } from '../../lib/server/validate.ts';

export async function setStopSwitchAction(running: unknown): Promise<ActionResult<{ status: 'set' | 'missing' }>> {
  return runAction<{ status: 'set' | 'missing' }>(async () => {
    const viewer = await requireAction('tokens:kill-switch');
    const input = parse('stopSwitch', { running });
    const db = await liveDb();
    const who = { userId: viewer.userId, role: viewer.role };
    // On again: the owner only, checked before the step-up (setRunning checks again).
    if (input.running && !(await isCarlos(db, viewer.userId, new Date()))) {
      await setRunning(db, who, true);
      throw new ActionRefused('denied');
    }
    // ottis:stop is critical: a step-up from the last 10 minutes.
    if (!stepUpFresh(viewer.stepUpAt, Date.now())) throw new ActionRefused('step-up');
    const status = await setRunning(db, who, input.running);
    if (status === 'denied') throw new ActionRefused('denied');
    return { ok: true, status };
  });
}
