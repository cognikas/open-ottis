'use server';

// Reveal one phone number or WhatsApp id (superadmin, fresh TOTP). The audit entry is written
// before the value is read; if it cannot be written the reveal is refused. Never audit the value.
import { audit } from '../../lib/server/audit.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { resolveDocId, revealValue } from '../../lib/server/policy.ts';
import { parse } from '../../lib/server/validate.ts';

type Reveal = { value: string | null };
export type RevealResult = ActionResult<Reveal>;

export async function revealAction(raw: unknown): Promise<RevealResult> {
  return runAction<Reveal>(async () => {
    const viewer = await requireAction('phone:reveal', { critical: 'phone:reveal' });
    const input = parse('reveal', raw);
    const db = await liveDb();
    const id = await resolveDocId(db, input.id);
    if (id === null) return { ok: true, value: null };
    const kind = id.startsWith('person:') ? 'person' : id.startsWith('chat:') ? 'chat' : 'settings';
    const event = {
      type: 'phone.reveal' as const,
      actor: { userId: viewer.userId, role: viewer.role },
      target: { kind, id },
      meta: { field: input.field, index: input.index },
    };
    // Throws AuditUnavailable when the entry cannot be written: runAction answers "unavailable".
    await audit(db, { ...event, outcome: 'ok' }, { required: true });
    const value = await revealValue(db, { ...input, id });
    if (value === null) await audit(db, { ...event, outcome: 'failed', meta: { ...event.meta, why: 'nothing to reveal' } });
    return { ok: true, value };
  });
}
