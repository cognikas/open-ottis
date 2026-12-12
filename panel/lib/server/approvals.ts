// Tool approvals (docs/phase-2b.md §7): asks where the owner user is the actor; only that user
// sees and decides them (carlos-guard.ts).
// Shown values are typed, capped and rendered as text.
// Approve takes a single-use authenticator code entered for it (stepup.ts verifyApprovalCode) and
// is refused before any code is checked while the Stop switch is off. Reject takes no code.
// The panel writes only status, approvedBy/approvedAt, rejectedBy/rejectedAt, on an approval still
// open; the rest lives in the tools' records.
import type { Db } from 'mongodb';
import { audit } from './audit.ts';
import { TOOLS_COLLECTIONS } from './collections.ts';
import { readStopSwitch } from './stop-switch.ts';

// The tools' values, mirrored; tests/panel/carlos-session.test.js checks each against its source.
/** The tools' approval ids (tools/handlers/ask.ts, approvalIdFor; tools/handlers/approved.ts, APPROVAL_ID). */
export const APPROVAL_ID_RE = /^apr:[0-9a-f]{20}$/;
/** The tools run an approval only this soon after it was approved (tools/handlers/send.ts, APPROVAL_FRESH_MS). */
export const APPROVAL_RUN_MS = 15 * 60 * 1000;
/** How far ahead of the tools' clock an approvedAt may be (tools/events/model.ts, MAX_FUTURE_MS). */
export const APPROVAL_AHEAD_MS = 2 * 60 * 1000;
/** An approval expires 24 h after it was asked (tools/handlers/expiry.ts, QUESTION_OPEN_MS). */
export const APPROVAL_OPEN_MS = 24 * 60 * 60 * 1000;
/** The statuses the panel may decide from. */
const OPEN = ['pending', 'approved'];
const STATUSES = ['pending', 'approved', 'executing', 'executed', 'rejected', 'expired'] as const;
export type ApprovalStatus = (typeof STATUSES)[number];

const MAX_TEXT = 8000;
const MAX_NAME = 200;

export interface ApprovalView {
  id: string;
  status: ApprovalStatus | 'unknown';
  at: string | null;
  tool: 'send_message' | 'relay' | null;
  to: { kind: 'chat' | 'session' | null; name: string };
  /** The full text that would go out (a relay: the original, verbatim, with its media label). */
  text: string;
  /** A relay: the chat the original is in. */
  from: { name: string; kind: 'text' | 'media' | null } | null;
  /** The message that woke Ottis (names and the local time, never ids). */
  trigger: { chat: string | null; sender: string | null; time: string | null; text: string | null } | null;
  ruleId: string | null;
  reason: string | null;
  approvedAt: string | null;
  rejectedAt: string | null;
  executedAt: string | null;
  expiredAt: string | null;
  /** Approved under 15 minutes ago: the tools still run it (once Ottis runs). */
  fresh: boolean;
}

type Doc = Record<string, unknown>;
const text = (v: unknown, max: number): string | null => {
  if (typeof v !== 'string') return null;
  return v.length > max ? `${v.slice(0, max)} […cut]` : v;
};
const iso = (v: unknown): string | null => (v instanceof Date && !Number.isNaN(v.getTime()) ? v.toISOString() : null);
const obj = (v: unknown): Doc | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : null);

/** The stored approval as the page shows it: known fields only, typed, capped. */
export function approvalView(doc: Doc, now: Date): ApprovalView {
  const status = (STATUSES as readonly unknown[]).includes(doc.status) ? (doc.status as ApprovalStatus) : 'unknown';
  const to = obj(doc.to);
  const from = obj(doc.from);
  const trigger = obj(doc.trigger);
  const approvedAt = doc.approvedAt instanceof Date ? doc.approvedAt : null;
  const age = approvedAt ? now.getTime() - approvedAt.getTime() : Infinity;
  return {
    id: String(doc._id),
    status,
    at: iso(doc.at),
    tool: doc.tool === 'send_message' || doc.tool === 'relay' ? doc.tool : null,
    to: { kind: to?.kind === 'chat' || to?.kind === 'session' ? to.kind : null, name: text(to?.name, MAX_NAME) ?? 'Unknown' },
    text: text(doc.text, MAX_TEXT) ?? '',
    from: from ? { name: text(from.name, MAX_NAME) ?? 'Unknown', kind: from.kind === 'text' || from.kind === 'media' ? from.kind : null } : null,
    trigger: trigger
      ? { chat: text(trigger.chat, MAX_NAME), sender: text(trigger.sender, MAX_NAME), time: text(trigger.time, 60), text: text(trigger.text, MAX_TEXT) }
      : null,
    ruleId: text(doc.ruleId, 120),
    reason: text(doc.reason, 200),
    approvedAt: iso(doc.approvedAt),
    rejectedAt: iso(doc.rejectedAt),
    executedAt: iso(doc.executedAt),
    expiredAt: iso(doc.expiredAt),
    fresh: status === 'approved' && freshAge(age),
  };
}

/** Approved this long ago, the tools may still run it (APPROVAL_FRESH_MS, MAX_FUTURE_MS). */
const freshAge = (age: number): boolean => age >= -APPROVAL_AHEAD_MS && age < APPROVAL_RUN_MS;

/**
 * The decisions an open approval offers: approve and/or reject (a fresh approved one: reject
 * only).
 */
export const decisionMode = (a: Pick<ApprovalView, 'status' | 'fresh'>): 'pending' | 'again' | 'waiting' =>
  a.status === 'pending' ? 'pending' : a.fresh ? 'waiting' : 'again';

/** Open ones (pending, approved, running), oldest first; then the last decided ones, newest first. */
export async function listApprovals(db: Db, now: Date): Promise<{ open: ApprovalView[]; recent: ApprovalView[] }> {
  const coll = db.collection<Doc>(TOOLS_COLLECTIONS.approvals);
  const open = await coll.find({ status: { $in: ['pending', 'approved', 'executing'] } }).sort({ at: 1 }).limit(50).toArray();
  const recent = await coll.find({ status: { $in: ['executed', 'rejected', 'expired'] } }).sort({ at: -1 }).limit(30).toArray();
  return { open: open.map((d) => approvalView(d, now)), recent: recent.map((d) => approvalView(d, now)) };
}

export async function getApproval(db: Db, id: string, now: Date): Promise<ApprovalView | null> {
  if (!APPROVAL_ID_RE.test(id)) return null;
  const doc = await db.collection<Doc>(TOOLS_COLLECTIONS.approvals).findOne({ _id: id } as never);
  return doc ? approvalView(doc, now) : null;
}

export type ApproveOutcome = 'approved' | 'stopped' | 'waiting' | 'code-invalid' | 'code-reused' | 'locked' | 'not-open' | 'expired' | 'not-found';
export type CodeCheck = () => Promise<'ok' | 'invalid' | 'reused' | 'locked'>;

interface Who {
  userId: string;
  role: string;
}

/**
 * Approve: only an open approval under 24 h old, with Ottis running ('stopped') and not
 * approved in the last 15 minutes ('waiting', no code spent); then `check` verifies the code
 * and the write matches it still open. The caller has made sure this user is the owner user.
 */
export async function approveApproval(db: Db, who: Who, id: string, check: CodeCheck, clock: () => Date = () => new Date()): Promise<ApproveOutcome> {
  if (!APPROVAL_ID_RE.test(id)) return 'not-found';
  const coll = db.collection<Doc>(TOOLS_COLLECTIONS.approvals);
  const p = await coll.findOne({ _id: id } as never, { projection: { status: 1, at: 1, tool: 1, approvedAt: 1 } });
  if (!p) return 'not-found';
  if (!OPEN.includes(p.status as string)) return 'not-open';
  if (!(p.at instanceof Date) || clock().getTime() - p.at.getTime() >= APPROVAL_OPEN_MS) return 'expired';
  if (!(await readStopSwitch(db)).running) return 'stopped';
  if (p.status === 'approved' && p.approvedAt instanceof Date && freshAge(clock().getTime() - p.approvedAt.getTime())) return 'waiting';
  const code = await check();
  if (code !== 'ok') return code === 'reused' ? 'code-reused' : code === 'locked' ? 'locked' : 'code-invalid';
  const at = clock();
  const r = await coll.updateOne({ _id: id, status: { $in: OPEN } } as never, { $set: { status: 'approved', approvedBy: who.userId, approvedAt: at } });
  if (r.modifiedCount !== 1) return 'not-open';
  await audit(db, { type: 'approval.approve', outcome: 'ok', actor: who, target: { kind: 'approval', id }, meta: { tool: typeof p.tool === 'string' ? p.tool : null, again: p.status === 'approved' } });
  return 'approved';
}

/** Reject (no code: nothing goes out). Only an open approval; one the tools are running is not. */
export async function rejectApproval(db: Db, who: Who, id: string, clock: () => Date = () => new Date()): Promise<'rejected' | 'not-open' | 'not-found'> {
  if (!APPROVAL_ID_RE.test(id)) return 'not-found';
  const coll = db.collection<Doc>(TOOLS_COLLECTIONS.approvals);
  const r = await coll.updateOne({ _id: id, status: { $in: OPEN } } as never, { $set: { status: 'rejected', rejectedBy: who.userId, rejectedAt: clock() } });
  if (r.modifiedCount !== 1) return (await coll.findOne({ _id: id } as never, { projection: { _id: 1 } })) ? 'not-open' : 'not-found';
  await audit(db, { type: 'approval.reject', outcome: 'ok', actor: who, target: { kind: 'approval', id } });
  return 'rejected';
}
