// Alerts the tools service raises (docs/phase-2b.md §5.8), inserted into ottismanager_alerts.
// An alert carries a type, a time and ids: never text, phone numbers, tokens or secrets.
import type { Db } from 'mongodb';
import list from 'ottis/db/panel-collections.json' with { type: 'json' };

export const TOOLS_ALERT_TYPES = Object.freeze({
  'tools.approval-waiting': 'info',
  'box.resumed': 'info',
  'tools.send-unknown': 'warning',
  'tools.no-event': 'warning',
  'tools.token-denied-burst': 'warning',
  'tools.hold-expired': 'warning',
  'tools.reminder-lost': 'warning',
  'tools.lease-expired': 'warning',
  'token.loop-expiring': 'warning',
  'tools.policy-unavailable': 'critical',
  'tools.audit-failed': 'critical',
  'box.paused': 'critical',
} as const);
export type ToolsAlertType = keyof typeof TOOLS_ALERT_TYPES;

export const ALERTS_COLLECTION: string = list.panel.alerts;

// The id fields an alert may carry (id-shaped values only).
const ID_FIELDS = new Set(['tokenId', 'sessionId', 'kind', 'count', 'code']);
const ID_VALUE = /^[A-Za-z0-9:._-]{1,80}$/;

/** Only allowlisted id fields with id-shaped values (or finite numbers). */
export function alertIds(ids: Record<string, unknown>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(ids)) {
    if (!ID_FIELDS.has(k)) continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string' && ID_VALUE.test(v)) out[k] = v;
  }
  return out;
}

/** Raises one alert: true once it is stored, false when it is not (the caller tries again later). */
export type RaiseAlert = (type: ToolsAlertType, ids?: Record<string, unknown>) => Promise<boolean>;

/** Stores alerts. A failure is reported on stderr (the type only) and returned as false, never thrown. */
export function alertRaiser(db: () => Db, now: () => Date = () => new Date()): RaiseAlert {
  return async (type, ids = {}) => {
    try {
      await db().collection(ALERTS_COLLECTION).insertOne({ at: now(), type, severity: TOOLS_ALERT_TYPES[type], ids: alertIds(ids) });
      return true;
    } catch (err) {
      console.error(`ottis-tools: alert ${type} not recorded (${err instanceof Error ? err.name : 'unknown'})`);
      return false;
    }
  };
}
