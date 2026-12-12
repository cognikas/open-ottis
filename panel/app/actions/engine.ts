'use server';

// Ask the engine (screen 7): decide() on the loaded policy. Never writes.
import { liveDb } from '../../lib/server/db.ts';
import { askEngine, EngineInputError } from '../../lib/server/engine.ts';
import type { EngineAnswer } from '../../lib/server/engine.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { loadSnapshot } from '../../lib/server/policy.ts';
import { parse } from '../../lib/server/validate.ts';

type Ask = { answer: EngineAnswer | null; problem: string | null };
export type AskResult = ActionResult<Ask>;

export async function askEngineAction(raw: unknown): Promise<AskResult> {
  return runAction<Ask>(async () => {
    await requireAction('engine:ask');
    const input = parse('engineAsk', raw);
    const snap = await loadSnapshot(await liveDb());
    try {
      return { ok: true, answer: askEngine(input, snap), problem: null };
    } catch (err) {
      if (err instanceof EngineInputError) return { ok: true, answer: null, problem: err.message };
      throw err;
    }
  });
}
