// Pickup of panel approvals (docs/phase-2b.md §7): runs each approved approval through redecide()
// as the owner's session, once, in the order documented above redecide (send.ts).
// Trusts only an approval's _id, status, approvedBy and approvedAt; the action is found by its own
// approvalId and its event read sealed; with Ottis stopped nothing is used (docs/phase-2b.md §7). Outside shadow mode, one
// made in shadow is never run (the ask sweep expires it).
import type { Db } from 'mongodb';
import { auditOutcome } from '../audit.ts';
import type { AuditWriter } from '../audit.ts';
import { carlosUserId, idForms } from '../events/carlos.ts';
import { ACTIONS, MAX_FUTURE_MS } from '../events/model.ts';
import type { Directory, KnownEvent } from '../events/model.ts';
import type { LoadedPolicy } from '../policy.ts';
import { ottisRunning } from '../state.ts';
import { APPROVALS } from './questions.ts';
import { APPROVAL_FRESH_MS, NOT_APPROVED_MESSAGE, NOT_WAITING_MESSAGE, redecide, STOPPED_MESSAGE } from './send.ts';
import type { SendDeps } from './send.ts';
import { notShadowWork } from './shadow.ts';

/** At most this many approvals are run per pass. */
const BATCH = 10;
/** The approval id format (ask.ts approvalIdFor; the panel's APPROVAL_ID_RE mirrors it). */
export const APPROVAL_ID = /^apr:[0-9a-f]{20}$/;
/** A failing approval is audited at most this often. */
export const FAILURE_AUDIT_MS = 5 * 60 * 1000;
/** The failure times kept, at most (the oldest go first). */
const MAX_FAILURES_KEPT = 500;
/** redecide's answers for "nothing was done": not audited. */
const NOTHING_DONE = new Set([NOT_APPROVED_MESSAGE, NOT_WAITING_MESSAGE, STOPPED_MESSAGE]);

export interface ApprovedDeps {
    /** What redecide() needs. */
  send: SendDeps;
  audit: AuditWriter;
    /** The action's own event as a handler sees it, or null when it cannot be known. */
  eventOf: (db: Db, id: string, dir: Directory, now: Date) => Promise<KnownEvent | null>;
    /** The time each approval is run at (default: the system clock). */
  clock?: () => Date;
    /** When each approval's last failure was audited (kept by the caller). */
  failures?: Map<string, number>;
}

const DEFAULT_FAILURES = new Map<string, number>();

/** True when this failure is to be audited: the first, or 5 minutes after the last. */
function auditFailure(failures: Map<string, number>, approvalId: string, at: Date): boolean {
  const last = failures.get(approvalId);
  if (last !== undefined && at.getTime() - last < FAILURE_AUDIT_MS) return false;
  failures.delete(approvalId);
  failures.set(approvalId, at.getTime());
  while (failures.size > MAX_FAILURES_KEPT) failures.delete(failures.keys().next().value as string);
  return true;
}

interface WaitingAction {
  _id: unknown;
  eventId?: unknown;
  toolUseId?: unknown;
}

/** Runs the approvals approved in the last 15 minutes whose action still waits; returns how many were decided again. */
export async function runApproved(deps: ApprovedDeps, db: Db, policy: LoadedPolicy, now: Date): Promise<number> {
  if (!(await ottisRunning(() => db))) return 0; // stopped: every approval stays approved
  const carlos = await carlosUserId(db, now);
  if (!carlos) return 0; // no owner user: nothing the owner approved can run (redecide refuses it too)
  const approvals = db.collection<Record<string, unknown>>(APPROVALS);
  const actions = db.collection<Record<string, unknown>>(ACTIONS);
  const ready = await approvals
    .find(
      {
        status: 'approved',
        approvedBy: { $in: idForms(carlos) },
        approvedAt: { $gte: new Date(now.getTime() - APPROVAL_FRESH_MS), $lte: new Date(now.getTime() + MAX_FUTURE_MS) },
        ...notShadowWork(deps.send.mode),
      } as never,
      { projection: { _id: 1 } },
    )
    .sort({ approvedAt: 1 })
    .limit(BATCH)
    .toArray();
  const clock = deps.clock ?? (() => new Date());
  const failures = deps.failures ?? DEFAULT_FAILURES;
  let n = 0;
  for (const p of ready) {
    const approvalId = p._id;
    if (typeof approvalId !== 'string' || !APPROVAL_ID.test(approvalId)) continue;
    // The action by its own approvalId, still waiting for this approval.
    const a = (await actions.findOne({ approvalId, status: 'awaiting-approval' }, { projection: { _id: 1, eventId: 1, toolUseId: 1 } })) as WaitingAction | null;
    if (!a || typeof a.eventId !== 'string' || typeof a.toolUseId !== 'string') continue; // the sweep ends it (expiry.ts)
    // A fresh clock per approval: redecide checks the 15 minutes against it.
    const at = clock();
    const event = await deps.eventOf(db, a.eventId, policy.directory as Directory, at);
    if (!event) continue; // it expires with its 24 h
    const action = { eventId: a.eventId, toolUseId: a.toolUseId };
    try {
      const res = await redecide(deps.send, { action, event, as: { mode: 'carlos', approvalId }, policy, now: at });
      const r = res.result;
      if (r.is_error && NOTHING_DONE.has(String(r.content.message))) continue;
      n += 1;
      await deps
        .audit({
          at,
          type: 'action.redecided',
          eventId: action.eventId,
          toolUseId: action.toolUseId,
          by: 'approval',
          refId: approvalId,
          answerEventId: null,
          actor: res.audit?.actor ?? null,
          verdict: res.audit?.verdict ?? null,
          ruleId: res.audit?.ruleId ?? null,
          outcome: auditOutcome(r, res.audit),
          error: r.is_error ? r.content.error : null,
          targetChatId: res.audit?.targetChatId ?? null,
          messageIds: res.audit?.messageIds ?? [],
        })
        .catch(() => undefined);
    } catch {
      // Something may have gone out: keep what happened; retried by a later pass, audited at most every 5 minutes.
      if (!auditFailure(failures, approvalId, at)) continue;
      console.error('ottis-tools: running an approved action failed');
      await deps
        .audit({
          at,
          type: 'action.redecided',
          eventId: action.eventId,
          toolUseId: action.toolUseId,
          by: 'approval',
          refId: approvalId,
          answerEventId: null,
          actor: null,
          verdict: null,
          ruleId: null,
          outcome: 'error',
          error: 'unavailable',
          targetChatId: null,
          messageIds: [],
        })
        .catch(() => undefined);
    }
  }
  return n;
}
