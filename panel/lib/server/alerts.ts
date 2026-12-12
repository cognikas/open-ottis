// Alerts (docs/phase-1-g.md §7): stored in ottismanager_alerts (TTL 180 days), listed and pushed on
// /ws/alerts.
// Never phone numbers, names, tokens or secrets.
import type { Db } from 'mongodb';
import { COLLECTIONS } from './collections.ts';
import { maskDeep } from './mask.ts';
import { emit } from './events.ts';

export const ALERT_TYPES = {
  'auth.failed-burst': 'warning',
  'auth.superadmin-login': 'info',
  'token.created': 'info',
  'token.revoked': 'info',
  'token.killswitch': 'critical',
  // A loop token expiring within 14 days (docs/phase-2b.md §3), with {tokenId, kind}.
  'token.loop-expiring': 'warning',
  'user.role-changed': 'warning',
  'policy.load-failed': 'critical',
  // Proposals (docs/phase-2.md §8).
  'proposal.created': 'info',
  'proposal.refused': 'warning',
  'proposal.widening-applied': 'warning',
  // The tools service and the box client (docs/phase-2b.md §5.8); tools/alerts.ts lists the same
  // types.
  'tools.approval-waiting': 'info',
  'box.resumed': 'info',
  'tools.send-unknown': 'warning',
  'tools.no-event': 'warning',
  'tools.token-denied-burst': 'warning',
  'tools.hold-expired': 'warning',
  'tools.reminder-lost': 'warning',
  'tools.lease-expired': 'warning',
  'tools.policy-unavailable': 'critical',
  'tools.audit-failed': 'critical',
  'box.paused': 'critical',
  // The Stop switch set, either way (docs/phase-2b.md §7), with {userId, kind}.
  'ottis.stop-switch': 'critical',
  // A superadmin's two-factor reset and the owner mark taken off with it, with {userId?,
  // targetUserId, kind}.
  'user.2fa-reset': 'critical',
  // Another superadmin ended the owner user's sessions, with {userId, targetUserId}.
  'user.carlos-sessions-revoked': 'critical',
} as const;
export type AlertType = keyof typeof ALERT_TYPES;
export type Severity = (typeof ALERT_TYPES)[AlertType];

/** Only these id fields may travel in an alert. */
const ID_FIELDS = new Set(['userId', 'tokenId', 'targetUserId', 'sessionId', 'subject', 'count', 'kind', 'role', 'proposalId', 'collection', 'code', 'widening']);
const ID_VALUE = /^[A-Za-z0-9:._-]{1,80}$/;

export interface Alert {
  id: string;
  type: AlertType;
  severity: Severity;
  at: string;
  ids: Record<string, string | number>;
}

/** Keeps only allowlisted id fields with id-shaped values (numbers masked as a backstop). */
export function alertIds(ids: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(ids)) {
    if (!ID_FIELDS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && ID_VALUE.test(v)) out[k] = maskDeep(v);
  }
  return out;
}

export function toAlert(doc: { _id: unknown; type: unknown; at: unknown; ids?: unknown }): Alert | null {
  if (typeof doc.type !== 'string' || !(doc.type in ALERT_TYPES) || !(doc.at instanceof Date)) return null;
  const type = doc.type as AlertType;
  return {
    id: String(doc._id),
    type,
    severity: ALERT_TYPES[type],
    at: doc.at.toISOString(),
    ids: alertIds(doc.ids !== null && typeof doc.ids === 'object' ? (doc.ids as Record<string, unknown>) : {}),
  };
}

/** Stores an alert. Failures are reported on stderr (type only) and never thrown. */
export async function raiseAlert(db: Db, type: AlertType, ids: Record<string, unknown> = {}): Promise<void> {
  try {
    await db.collection(COLLECTIONS.panel.alerts).insertOne({ at: new Date(), type, severity: ALERT_TYPES[type], ids: alertIds(ids) });
    emit('alert.raised', {});
  } catch (err) {
    console.error(`alerts: could not record ${type} (${(err as Error).name})`);
  }
}

/** Alerts newer than `since` (oldest first), at most `limit`. */
export async function alertsSince(db: Db, since: Date, limit = 100): Promise<Alert[]> {
  const docs = await db.collection(COLLECTIONS.panel.alerts).find({ at: { $gt: since } }).sort({ at: 1 }).limit(limit).toArray();
  return docs.map((d) => toAlert(d as never)).filter((a): a is Alert => a !== null);
}

export async function recentAlerts(db: Db, limit = 200): Promise<Alert[]> {
  const docs = await db.collection(COLLECTIONS.panel.alerts).find({}).sort({ at: -1 }).limit(limit).toArray();
  return docs.map((d) => toAlert(d as never)).filter((a): a is Alert => a !== null);
}
