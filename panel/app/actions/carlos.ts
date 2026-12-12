'use server';

// The owner's actions (docs/phase-2b.md §7): approvals, talk line, presence ping. Only the owner
// (carlos-guard.ts); the author is the server session's user, never anything the client sends.
import { headers } from 'next/headers';
import { approveApproval, rejectApproval } from '../../lib/server/approvals.ts';
import type { ApproveOutcome } from '../../lib/server/approvals.ts';
import { auth } from '../../lib/server/auth-next.ts';
import { requireCarlosAction } from '../../lib/server/carlos-guard.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { presencePing } from '../../lib/server/presence.ts';
import { verifyApprovalCode } from '../../lib/server/stepup.ts';
import { readStopSwitch } from '../../lib/server/stop-switch.ts';
import { cleanTalkText, postTalkLine } from '../../lib/server/talk.ts';
import { InvalidInput, parse } from '../../lib/server/validate.ts';

type Approved = { status: ApproveOutcome; running: boolean };

/** Approve a tool ask: a code entered for this approval (single-use), checked and written in one step. */
export async function approveToolAction(raw: unknown): Promise<ActionResult<Approved>> {
  return runAction<Approved>(async () => {
    const viewer = await requireCarlosAction('approval:approve');
    const input = parse('toolApprovalDecision', raw);
    const db = await liveDb();
    const h = new Headers(await headers());
    const who = { userId: viewer.userId, role: viewer.role };
    const status = await approveApproval(db, who, input.id, () => verifyApprovalCode(auth(), db, h, { ...who, sessionId: viewer.sessionId }, input.code));
    return { ok: true, status, running: (await readStopSwitch(db)).running };
  });
}

/** Reject a tool ask (no code: nothing goes out). */
export async function rejectToolAction(id: unknown): Promise<ActionResult<{ status: 'rejected' | 'not-open' | 'not-found' }>> {
  return runAction(async () => {
    const viewer = await requireCarlosAction('approval:reject');
    const input = parse('toolApprovalId', { id });
    return { ok: true, status: await rejectApproval(await liveDb(), { userId: viewer.userId, role: viewer.role }, input.id) };
  });
}

/** A line on the talk page: the owner, a step-up from the last 10 minutes. */
export async function postTalkAction(text: unknown): Promise<ActionResult> {
  return runAction(async () => {
    const viewer = await requireCarlosAction('talk:send', { critical: 'talk:send' });
    const input = parse('talkSend', { text });
    const clean = cleanTalkText(input.text);
    if (clean === null) throw new InvalidInput('talkSend');
    await postTalkLine(await liveDb(), { userId: viewer.userId, role: viewer.role }, clean);
    return { ok: true };
  });
}

/** The page is open, visible and used: counted only for the owner, written at most once a minute. */
export async function presencePingAction(): Promise<ActionResult<{ counted: boolean }>> {
  return runAction<{ counted: boolean }>(async () => {
    const viewer = await requireAction(null);
    return { ok: true, ...(await presencePing(await liveDb(), viewer.userId, new Date())) };
  });
}
