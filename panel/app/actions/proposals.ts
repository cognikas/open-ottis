'use server';

// Proposals (docs/phase-2.md §7): propose, withdraw, approve (a code per approval), reject, apply again.
import { headers } from 'next/headers';
import { auth } from '../../lib/server/auth-next.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { applyDeps, proposalDigestKey } from '../../lib/server/policy-writer.ts';
import { applyProposal, approveProposal, createProposal, rejectProposal, withdrawProposal } from '../../lib/server/proposals.ts';
import type { ApplyResult } from '../../lib/server/proposals.ts';
import { verifyApprovalCode } from '../../lib/server/stepup.ts';
import { InvalidInput, parse } from '../../lib/server/validate.ts';

const MAX_CHANGE_JSON = 32 * 1024;

/** What a refusal code means, for the form (the codes are the core's, policy/proposals.js). */
const PROBLEMS: Record<string, string> = {
  'unknown-collection': 'Unknown collection.',
  'bad-id': 'That id does not belong to the collection (or, for a create, does not match the document).',
  'bad-change': 'The change has the wrong shape: a create takes {"doc": {...}}, an update {"set": {...}, "unset": [...]}.',
  'forbidden-field': "A proposal never sets _id, createdAt, updatedAt, locked, a relay's content, or a field the runtime maintains.",
  'masked-value': 'A value holds mask text (•••, a masked id or number): enter the full value, never the masked one.',
  'hidden-characters': 'A value holds an invisible, control or direction-changing character.',
  'unknown-field': 'A field the collection does not have.',
  'unsafe-key': 'A key starting with "$", holding a ".", or a prototype name; or the value is nested too deep.',
  'not-found': 'No such document.',
  exists: 'That document already exists: propose an update.',
  'locked-rule': 'Locked rules cannot be proposed: only Carlos, in session, through a reviewed change.',
  stale: 'The document changed since the base you gave.',
  'no-op': 'That change changes nothing.',
  'invalid-document': 'The result fails its schema.',
  'checks-failed': 'The policy with this change fails the checks.',
  'bad-reason': 'The reason must be plain text, 1 to 1000 characters, without invisible or control characters.',
  'open-exists': 'There is already an open proposal on that document.',
  limit: 'Daily limit reached (20 proposals, 40 attempts a day, local time).',
};

type Created = { id: string | null; problem: string | null; detail: string | null };

/** Creates a proposal from the panel's form. The change arrives as JSON text and is parsed here. */
export async function createProposalAction(raw: unknown): Promise<ActionResult<Created>> {
  return runAction<Created>(async () => {
    const viewer = await requireAction('rules:propose');
    const form = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const { changeJson, ...rest } = form;
    if (typeof changeJson !== 'string' || changeJson.length > MAX_CHANGE_JSON) throw new InvalidInput('proposalCreate');
    let change: unknown;
    try {
      change = JSON.parse(changeJson);
    } catch {
      return { ok: true, id: null, problem: 'The change is not valid JSON.', detail: null };
    }
    // A browser's textarea sends line breaks as CRLF; the core allows only LF.
    const reason = typeof rest.reason === 'string' ? rest.reason.replaceAll('\r\n', '\n') : rest.reason;
    const input = parse('proposalCreate', { ...rest, reason, change });
    const r = await createProposal(await liveDb(), { kind: 'user', userId: viewer.userId, role: viewer.role }, input, { digestKey: proposalDigestKey() });
    if (r.ok) return { ok: true, id: r.proposal._id, problem: null, detail: null };
    return { ok: true, id: null, problem: PROBLEMS[r.code] ?? 'That proposal was not accepted.', detail: r.detail ?? null };
  });
}

export async function withdrawProposalAction(id: unknown): Promise<ActionResult> {
  return runAction(async () => {
    const viewer = await requireAction('rules:propose');
    const input = parse('proposalId', { id });
    const r = await withdrawProposal(await liveDb(), { userId: viewer.userId, role: viewer.role }, input.id);
    return r.ok ? { ok: true } : { ok: false, error: 'conflict' };
  });
}

type Applied = {
  status: 'applied' | 'refused' | 'unknown' | 'expired' | 'code-invalid' | 'code-reused' | 'locked';
  code: string | null;
  widening: number;
  reconciled: boolean;
};

function applied(r: ApplyResult): ActionResult<Applied> {
  if (!r.ok) return { ok: false, error: r.error };
  if (r.status === 'refused') return { ok: true, status: 'refused', code: r.code, widening: 0, reconciled: false };
  if (r.status === 'applied') return { ok: true, status: 'applied', code: null, widening: r.widening.length, reconciled: r.reconciled === true };
  return { ok: true, status: r.status, code: null, widening: 0, reconciled: false };
}

/** The approval's own TOTP code; a result when it is not accepted, else null. */
async function approvalCode(viewer: { userId: string; role: string; sessionId: string }, code: string): Promise<ActionResult<Applied> | null> {
  const outcome = await verifyApprovalCode(auth(), await liveDb(), new Headers(await headers()), viewer, code);
  if (outcome === 'ok') return null;
  const status = outcome === 'reused' ? 'code-reused' : outcome === 'locked' ? 'locked' : 'code-invalid';
  return { ok: true, status, code: null, widening: 0, reconciled: false };
}

/** Approve (superadmin, a TOTP code entered for this approval, single-use) and apply at once. */
export async function approveProposalAction(raw: unknown): Promise<ActionResult<Applied>> {
  return runAction<Applied>(async () => {
    const viewer = await requireAction('rules:approve');
    const input = parse('proposalDecision', raw);
    const refused = await approvalCode(viewer, input.code);
    if (refused) return refused;
    return applied(await approveProposal(await liveDb(), { userId: viewer.userId, role: viewer.role }, input.id, applyDeps()));
  });
}

/** Apply again (a code of its own): an approved proposal whose apply could not run, or whose outcome is unknown. */
export async function applyProposalAction(raw: unknown): Promise<ActionResult<Applied>> {
  return runAction<Applied>(async () => {
    const viewer = await requireAction('rules:approve');
    const input = parse('proposalDecision', raw);
    const refused = await approvalCode(viewer, input.code);
    if (refused) return refused;
    return applied(await applyProposal(await liveDb(), { userId: viewer.userId, role: viewer.role }, input.id, applyDeps()));
  });
}

/** Reject (superadmin; no step-up: it keeps the policy as it is). */
export async function rejectProposalAction(id: unknown): Promise<ActionResult> {
  return runAction(async () => {
    const viewer = await requireAction('rules:approve');
    const input = parse('proposalId', { id });
    const r = await rejectProposal(await liveDb(), { userId: viewer.userId, role: viewer.role }, input.id);
    return r.ok ? { ok: true } : { ok: false, error: 'conflict' };
  });
}
