// The 24 h of questions and approvals, swept every minute (docs/phase-2b.md §6.2, §7): open questions and
// actions awaiting approval expire (with their approvals, audited approval.expired); a rejected approval
// ends its action; an approval left `executing` 5 minutes is reset or marked executed; a question stuck
// `sending` becomes failed. Outside shadow mode, those made in shadow expire at once (shadow.ts). Only updates (a status
// claim each), never sends.
import type { Db } from 'mongodb';
import type { AuditWriter } from '../audit.ts';
import { ACTIONS } from '../events/model.ts';
import type { OpenWaMode } from '../openwa/types.ts';
import type { Notice } from './outcome.ts';
import { APPROVALS, QUESTION_OPEN_MS, QUESTIONS } from './questions.ts';
import type { QuestionDoc } from './questions.ts';
import { WAITING_STATUSES } from './send.ts';

/** The sweep runs this often. */
export const ASK_SWEEP_MS = 60_000;
/** A question still going out this long after it was stored is taken for failed. */
export const QUESTION_SENDING_MS = 5 * 60_000;
/** The approval statuses that expire with their action. */
const OPEN_APPROVAL = ['pending', 'approved', 'executing'];
/** An approval executing this long while its action still waits was left by a crash. */
export const APPROVAL_EXECUTING_MS = 5 * 60_000;
/** An action in these has not used its approval. */
const NOT_USED: readonly string[] = [...WAITING_STATUSES, 'checking', 'expired', 'rejected'];
const BATCH = 50;

export interface AskSweepDeps {
  db: () => Db;
  audit: AuditWriter;
  /** OTTIS_OPENWA_MODE: outside shadow, what was made in shadow expires now. */
  mode: OpenWaMode;
  now?: () => Date;
  everyMs?: number;
}

export interface AskSweep {
    /** One pass. Returns how many questions and approvals it expired. Never throws. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface WaitingAction {
  _id: unknown;
  eventId: string;
  toolUseId: string;
  approvalId?: unknown;
}

export function createAskSweep(deps: AskSweepDeps): AskSweep {
  const now = deps.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let logged = false;

    /** `key`: the action's own (eventId, toolUseId), or null when no action names this approval. */
  async function expireApproval(db: Db, approvalId: string, key: { eventId: string; toolUseId: string } | null, at: Date): Promise<boolean> {
    const took = await db.collection<Record<string, unknown>>(APPROVALS).updateOne({ _id: approvalId, status: { $in: OPEN_APPROVAL } } as never, { $set: { status: 'expired', expiredAt: at } });
    if (took.modifiedCount !== 1) return false;
    if (key) await deps.audit({ at, type: 'approval.expired', approvalId, eventId: key.eventId, toolUseId: key.toolUseId });
    return true;
  }

  async function pass(): Promise<number> {
    const db = deps.db();
    const at = now();
    const old = new Date(at.getTime() - QUESTION_OPEN_MS);
    const questions = db.collection<QuestionDoc>(QUESTIONS);
    const actions = db.collection<Record<string, unknown>>(ACTIONS);
    let n = 0;
        // Due: past its 24 h, or made in shadow while the mode is another.
    const due = (field: string): Record<string, unknown> => (deps.mode === 'shadow' ? { [field]: { $lte: old } } : { $or: [{ [field]: { $lte: old } }, { shadow: true }] });

    for (const q of await questions.find({ status: 'open', ...due('at') }).limit(BATCH).toArray()) {
      const took = await questions.updateOne({ _id: q._id, status: 'open' }, { $set: { status: 'expired', expiredAt: at } });
      if (took.modifiedCount !== 1) continue;
      n += 1;
      if (q.action) await actions.updateOne({ eventId: q.action.eventId, toolUseId: q.action.toolUseId, status: 'asked', questionId: q._id }, { $set: { status: 'expired', expiredAt: at } });
    }
        // An asked action whose question never opened expires on its own time all the same.
    for (const a of (await actions.find({ status: 'asked', ...due('askedAt') }).limit(BATCH).toArray()) as unknown as WaitingAction[]) {
      await actions.updateOne({ _id: a._id, status: 'asked' } as never, { $set: { status: 'expired', expiredAt: at } });
    }

    for (const a of (await actions.find({ status: 'awaiting-approval', ...due('askedAt') }).limit(BATCH).toArray()) as unknown as WaitingAction[]) {
      const took = await actions.updateOne({ _id: a._id, status: 'awaiting-approval' } as never, { $set: { status: 'expired', expiredAt: at } });
      if (took.modifiedCount !== 1) continue;
      if (typeof a.approvalId === 'string' && (await expireApproval(db, a.approvalId, a, at))) n += 1;
    }
    const approvals = db.collection<Record<string, unknown>>(APPROVALS);
    const pending = { status: 'pending', at: { $lte: old } };
        // One made in shadow goes approved or not: it is never run in another mode.
    const open = deps.mode === 'shadow' ? pending : { $or: [pending, { status: { $in: ['pending', 'approved'] }, shadow: true }] };
    for (const p of await approvals.find(open as never).limit(BATCH).toArray()) {
      if (typeof p._id !== 'string') continue;
      const a = (await actions.findOne({ approvalId: p._id }, { projection: { eventId: 1, toolUseId: 1 } })) as WaitingAction | null;
      const key = a && typeof a.eventId === 'string' && typeof a.toolUseId === 'string' ? { eventId: a.eventId, toolUseId: a.toolUseId } : null;
      if (a) await actions.updateOne({ _id: a._id, status: 'awaiting-approval', approvalId: p._id } as never, { $set: { status: 'expired', expiredAt: at } });
      if (await expireApproval(db, p._id, key, at)) n += 1;
    }
        // The few actions still awaiting, each with its own approval: rejected ends the action; executing for 5 minutes goes back to approved.
    for (const a of (await actions.find({ status: 'awaiting-approval' }).limit(BATCH).toArray()) as unknown as WaitingAction[]) {
      if (typeof a.approvalId !== 'string') continue;
      const p = await approvals.findOne({ _id: a.approvalId } as never, { projection: { status: 1, executingAt: 1 } });
      if (p?.status === 'rejected') await actions.updateOne({ _id: a._id, status: 'awaiting-approval', approvalId: a.approvalId } as never, { $set: { status: 'rejected', rejectedAt: at } });
      const since = p?.executingAt;
      if (p?.status === 'executing' && (!(since instanceof Date) || since.getTime() <= at.getTime() - APPROVAL_EXECUTING_MS)) {
        const same = since instanceof Date ? { executingAt: since } : { executingAt: { $exists: false } };
        await approvals.updateOne({ _id: a.approvalId, status: 'executing', ...same } as never, { $set: { status: 'approved' }, $unset: { executingAt: '', claimNonce: '' } });
      }
    }
        // An approval left `executing` 5 minutes whose action has left waiting was used: `executed`. Only `executing` ones, oldest first.
    const stale = { $or: [{ executingAt: { $lte: new Date(at.getTime() - APPROVAL_EXECUTING_MS) } }, { executingAt: { $exists: false } }] };
    for (const p of await approvals.find({ status: 'executing', ...stale } as never).sort({ executingAt: 1 }).limit(BATCH).toArray()) {
      if (typeof p._id !== 'string') continue;
      const a = await actions.findOne({ approvalId: p._id }, { projection: { status: 1 } });
      if (typeof a?.status !== 'string' || NOT_USED.includes(a.status)) continue;
      await approvals.updateOne({ _id: p._id, status: p.status } as never, { $set: { status: 'executed', executedAt: at } });
    }

        // Stuck going out: failed, so its ref is free again.
    for (const q of await questions.find({ status: 'sending', at: { $lte: new Date(at.getTime() - QUESTION_SENDING_MS) } }).limit(BATCH).toArray()) {
      await questions.updateOne({ _id: q._id, status: 'sending' }, { $set: { status: 'failed', code: 'stuck' } });
    }

    for (const q of await questions.find({ status: 'open', recheck: true }).limit(BATCH).toArray()) {
      const row = await actions.findOne({ eventId: q.record.eventId, toolUseId: q.record.toolUseId }, { projection: { notices: 1 } });
      const notices = (Array.isArray(row?.notices) ? row.notices : []) as Notice[];
      const entries = notices.filter((x) => x.kind === 'question' && x.questionId === q._id).flatMap((x) => x.sends ?? []);
      const found = entries.filter((s) => s.status === 'sent' && typeof s.key === 'string').map((s) => s.key as string);
            // Still to be checked by the send sweep.
      const open = entries.some((s) => (s.status === 'sending' || s.status === 'unknown') && s.checked !== true);
      await questions.updateOne({ _id: q._id, status: 'open' }, { $set: { sentKeys: [...new Set([...(q.sentKeys ?? []), ...found])], ...(open ? {} : { recheck: false }) } });
    }
    return n;
  }

  async function runOnce(): Promise<number> {
    if (running) return running;
    running = pass()
      .then((n) => {
        logged = false;
        return n;
      })
      .catch((err: unknown) => {
        if (!logged) console.error(`ottis-tools: the question and approval expiry failed (${err instanceof Error ? err.name : 'unknown'})`);
        logged = true;
        return 0;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => void runOnce(), deps.everyMs ?? ASK_SWEEP_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}
