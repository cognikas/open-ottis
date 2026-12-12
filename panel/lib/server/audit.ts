// Audit log (docs/phase-1-g.md §7): one document per event in ottismanager_audit (TTL 180 days).
// Never passwords, tokens, codes or phone numbers: secret-like keys dropped, strings scrubbed and
// capped, nesting limited.
import type { Db } from 'mongodb';
import { createHmac } from 'node:crypto';
import { COLLECTIONS } from './collections.ts';
import { scrubText } from './mask.ts';

export const AUDIT_TYPES = [
  'auth.login.ok',
  'auth.login.failed',
  'auth.logout',
  'auth.2fa.enroll',
  'auth.2fa.reset',
  'auth.stepup.ok',
  'auth.stepup.failed',
  'user.create',
  'user.role',
  'user.ban',
  'user.unban',
  'session.revoke',
  'token.create',
  'token.use',
  'token.revoke',
  'token.killswitch',
  'phone.reveal',
  'access.denied',
  'policy.load.failed',
  'proposal.create',
  'proposal.withdraw',
  'proposal.approve',
  'proposal.reject',
  'proposal.apply',
  'proposal.refuse',
  'proposal.expire',
  // The owner mark, tool approvals, talk lines (length only, never text), the Stop switch
  // (docs/phase-2b.md §7).
  'user.carlos',
  'approval.approve',
  'approval.reject',
  'talk.send',
  'ottis.stop-switch',
] as const;
export type AuditType = (typeof AUDIT_TYPES)[number];

export interface AuditEvent {
  type: AuditType;
  outcome: 'ok' | 'failed' | 'denied';
  actor?: { userId?: string; role?: string; tokenId?: string };
  target?: { kind: string; id: string };
  ip?: string;
  meta?: Record<string, unknown>;
}

const SECRET_KEY = /^(password|newpassword|currentpassword|pass|pwd|token|key|apikey|secret|code|otp|totp|backupcodes?|phone|phones|number|cookie|authorization|hash)$/i;
const MAX_STRING = 200;

/** Drops secret-like keys, masks numbers in strings, caps lengths and depth. */
export function sanitizeMeta(meta: unknown, depth = 0): unknown {
  if (depth > 3) return '[depth]';
  if (typeof meta === 'string') return scrubText(meta).slice(0, MAX_STRING);
  if (typeof meta === 'number' || typeof meta === 'boolean' || meta === null) return meta;
  if (meta instanceof Date) return meta;
  if (Array.isArray(meta)) return meta.slice(0, 20).map((v) => sanitizeMeta(v, depth + 1));
  if (typeof meta === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta as Record<string, unknown>).slice(0, 30)) {
      if (SECRET_KEY.test(k) || k.startsWith('$')) continue;
      out[k.slice(0, 60)] = sanitizeMeta(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

/** A tool approval's id is a hash, never a number: kept whole, so it matches the tools' audit. */
const TOOL_APPROVAL_ID = /^apr:[0-9a-f]{20}$/;
const targetId = (id: string): string => (TOOL_APPROVAL_ID.test(id) ? id : scrubText(id).slice(0, 120));

export function auditDocument(event: AuditEvent, now = new Date()): Record<string, unknown> {
  const doc: Record<string, unknown> = { at: now, type: event.type, outcome: event.outcome };
  if (event.actor) doc.actor = sanitizeMeta(event.actor);
  if (event.target) doc.target = { kind: String(event.target.kind).slice(0, 40), id: targetId(String(event.target.id)) };
  if (event.ip) doc.ip = String(event.ip).slice(0, 64);
  if (event.meta) doc.meta = sanitizeMeta(event.meta);
  return doc;
}

export class AuditUnavailable extends Error {
  constructor(type: string) {
    super(`audit unavailable (${type})`);
    this.name = 'AuditUnavailable';
  }
}

/**
 * Writes one audit event (insert only). A failed write goes to stderr (type only); with {
 * required: true } it throws AuditUnavailable and the caller refuses.
 */
export async function audit(db: Db, event: AuditEvent, opts: { required?: boolean } = {}): Promise<void> {
  try {
    await db.collection(COLLECTIONS.panel.audit).insertOne(auditDocument(event));
  } catch (err) {
    console.error(`audit: could not record ${event.type} (${(err as Error).name})`);
    if (opts.required) throw new AuditUnavailable(event.type);
  }
}

/** Token use: the first use of each token in each minute (one document, insert only). */
export async function auditTokenUse(db: Db, token: { id: string; userId: string; kind: string }, scope: string, now = new Date()): Promise<void> {
  const minute = new Date(Math.floor(now.getTime() / 60_000) * 60_000);
  try {
    await db.collection<{ _id: string } & Record<string, unknown>>(COLLECTIONS.panel.audit).insertOne({
      _id: `token.use:${token.id}:${minute.toISOString()}`,
      at: minute,
      type: 'token.use',
      outcome: 'ok',
      actor: { userId: token.userId, tokenId: token.id },
      meta: { kind: token.kind, scope },
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) return; // already recorded this minute
    console.error(`audit: could not record token.use (${(err as Error).name})`);
  }
}

/** A keyed hash of a login name, to count failed logins per account without storing the name. */
export function subjectHash(secret: string, email: string): string {
  return createHmac('sha256', secret).update(`login:${email.trim().toLowerCase()}`).digest('base64url').slice(0, 22);
}

export interface AuditView {
  id: string;
  at: string;
  type: string;
  outcome: string;
  actor: { userId?: string; role?: string; tokenId?: string } | null;
  target: { kind: string; id: string } | null;
  ip: string | null;
  meta: Record<string, unknown> | null;
}

/** The latest audit events (Security events page, superadmin only), optionally one type. */
export async function recentAudit(db: Db, opts: { limit?: number; type?: AuditType } = {}): Promise<AuditView[]> {
  const docs = await db
    .collection(COLLECTIONS.panel.audit)
    .find(opts.type ? { type: opts.type } : {})
    .sort({ at: -1 })
    .limit(Math.min(opts.limit ?? 200, 500))
    .toArray();
  return docs.map((d) => ({
    id: String(d._id),
    at: d.at instanceof Date ? d.at.toISOString() : '',
    type: String(d.type ?? ''),
    outcome: String(d.outcome ?? ''),
    actor: (sanitizeMeta(d.actor) as AuditView['actor']) ?? null,
    target: d.target && typeof d.target === 'object' ? { kind: String(d.target.kind), id: scrubText(String(d.target.id)) } : null,
    ip: typeof d.ip === 'string' ? d.ip : null,
    meta: (sanitizeMeta(d.meta) as Record<string, unknown> | undefined) ?? null,
  }));
}
