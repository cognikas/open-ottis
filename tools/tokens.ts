// The token step (docs/phase-2b.md §3, §5.2 step 1): a Bearer token, verified only by checkToolsToken (auth/tokens.js)
// against the live Better Auth documents, read with find. Then a per-token rate limit counted in Mongo (loop 240, session 30 a minute).
// The first use of each token in each minute goes to the tools' own audit.
// Refusals are audited on two budgets so a flood cannot hide a real token's refusal: those tied to a token record get their own
// entry (up to 30 a minute); the rest are counted and written as one summary a minute (flushDenied).
// Also the periodic check that raises token.loop-expiring once per loop token.
import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { boundSessionId, checkToolsToken, expiringLoopTokens, hashToken, isTokenFormat, TOKEN_KINDS } from 'ottis/auth/tokens';
import type { ToolsScope, ToolsTokenKind as ToolsKind } from 'ottis/auth/tokens';
import panelList from 'ottis/db/panel-collections.json' with { type: 'json' };
import type { RaiseAlert } from './alerts.ts';
import type { AuditWriter, Denial } from './audit.ts';
import { countHit, isMarked, mark, MINUTE_MS } from './ratelimit.ts';

const APIKEY = panelList.betterAuth.apikey;
const USER = panelList.betterAuth.user;
const SESSIONS = 'sessions';
const SETTINGS = 'settings';
const SETTINGS_ID = 'settings:main';

/** Refusals in one minute that raise tools.token-denied-burst (once that minute). */
export const DENIED_BURST = 10;
/** Refusals tied to a token record audited per minute; past that they are only counted. */
export const DENIED_AUDIT_PER_MINUTE = 30;
/** Minutes of refusal summaries kept for a retry when the audit cannot be written. */
const SUMMARY_BACKLOG = 60;

/** A verified caller: who holds the token, for the rest of the request. Never the token itself. */
export interface ToolsCaller {
  id: string;
  userId: string;
  kind: ToolsKind;
  scopes: string[];
  sessionId: string;
}

export type GateResult = { ok: true; caller: ToolsCaller } | { ok: false; reason: Denial | 'error'; retryAfterSec?: number };

export interface TokenNeed {
  kind: ToolsKind;
  /** One scope, or a list of which any one will do. */
  scope: ToolsScope | readonly ToolsScope[];
  /** The route's name, for the audit of a refusal. */
  route: string;
}

export interface TokenGateDeps {
  db: () => Db;
  audit: AuditWriter;
  raise: RaiseAlert;
  now?: () => number;
}

const BEARER = /^Bearer ([^\s]{1,200})$/;

/** The raw token from an Authorization header, or null (no header, another scheme, odd shape). */
export function bearerToken(header: unknown): string | null {
  if (typeof header !== 'string') return null;
  const m = BEARER.exec(header);
  return m && isTokenFormat(m[1]) ? (m[1] as string) : null;
}

/** The ids a Better Auth reference may be stored as: an ObjectId, or its hex string. */
function idForms(v: unknown): unknown[] {
  if (v instanceof ObjectId) return [v, v.toHexString()];
  if (typeof v === 'string' && /^[0-9a-f]{24}$/.test(v)) return [new ObjectId(v), v];
  if (typeof v === 'string' && v.length > 0 && v.length <= 64) return [v];
  return [];
}

type Doc = Record<string, unknown>;

/** The apikey document as checkToolsToken reads it (ids as strings, nothing else touched). */
function asRecord(doc: Doc) {
  return {
    id: String(doc._id),
    configId: doc.configId,
    referenceId: doc.referenceId instanceof ObjectId ? doc.referenceId.toHexString() : doc.referenceId,
    name: doc.name,
    enabled: doc.enabled,
    expiresAt: doc.expiresAt,
    permissions: doc.permissions,
    metadata: doc.metadata,
  };
}

const minuteIso = (ms: number) => new Date(Math.floor(ms / MINUTE_MS) * MINUTE_MS).toISOString();

export function createTokenGate({ db, audit, raise, now = Date.now }: TokenGateDeps) {
  /** The minute whose burst alert is stored (it is tried again on the next refusal until then). */
  let burstMinute: number | null = null;
  /** Refusals with no token record, per minute and reason, until their summary is written. */
  const anonymous = new Map<number, Partial<Record<Denial, number>>>();

  /** Writes one summary entry for each minute before `beforeMs` (all of them with Infinity). Never throws. */
  async function flushDenied(beforeMs: number = now()): Promise<number> {
    const current = Math.floor(beforeMs / MINUTE_MS) * MINUTE_MS;
    let written = 0;
    for (const [minute, counts] of [...anonymous].sort(([a], [b]) => a - b)) {
      if (minute >= current) break;
      const total = Object.values(counts).reduce((a, b) => a + (b ?? 0), 0);
      const r = await audit({ _id: `token.denied.summary:${minuteIso(minute)}`, at: new Date(minute), type: 'token.denied.summary', total, counts });
      if (r === 'failed') break; // the database is down: kept for the next flush
      anonymous.delete(minute);
      if (r === 'written') written += 1;
    }
    while (anonymous.size > SUMMARY_BACKLOG) anonymous.delete(Math.min(...anonymous.keys()));
    return written;
  }

  async function refused(reason: Denial, need: TokenNeed, at: number, extra: { why?: string; caller?: { tokenId: string; kind: ToolsKind } } = {}): Promise<void> {
    const minute = Math.floor(at / MINUTE_MS) * MINUTE_MS;
    if (!extra.caller) {
      const counts = anonymous.get(minute) ?? {};
      counts[reason] = (counts[reason] ?? 0) + 1;
      anonymous.set(minute, counts);
    }
    try {
      const { n } = await countHit(db(), 'denied', at);
      if (extra.caller) {
        const { n: tied } = await countHit(db(), 'denied:token', at);
        if (tied <= DENIED_AUDIT_PER_MINUTE) {
          await audit({ at: new Date(at), type: 'token.denied', reason, route: need.route, ...(extra.why ? { why: extra.why } : {}), caller: extra.caller });
        }
      } else {
        await flushDenied(at);
      }
      if (n >= DENIED_BURST && burstMinute !== minute && (await raise('tools.token-denied-burst', { count: n }))) burstMinute = minute;
    } catch {
      // Counting a refusal never changes the answer; the database is down and the caller is refused anyway.
    }
  }

  /** Verifies one use of a token for a route. Never throws: a database failure is 'error'. `count: false` rechecks a token during a request it already passed (a long poll): no rate count, no token.use entry. */
  async function check(authorization: unknown, need: TokenNeed, opts: { count?: boolean } = {}): Promise<GateResult> {
    const at = now();
    const raw = bearerToken(authorization);
    if (!raw) {
      await refused('malformed', need, at);
      return { ok: false, reason: 'malformed' };
    }
    let verdict: ReturnType<typeof checkToolsToken>;
    let tokenId: string | undefined;
    try {
      const d = db();
      const doc = await d.collection<Doc>(APIKEY).findOne(
        { key: hashToken(raw) },
        { projection: { _id: 1, configId: 1, referenceId: 1, name: 1, enabled: 1, expiresAt: 1, permissions: 1, metadata: 1 } },
      );
      const record = doc ? asRecord(doc) : null;
      tokenId = record?.id;
      let owner = null;
      let ottisSessionId: unknown;
      let session = null;
      if (record) {
        const ids = idForms(doc?.referenceId);
        const u = ids.length ? await d.collection<Doc>(USER).findOne({ _id: { $in: ids } } as never, { projection: { _id: 1, role: 1, banned: 1, banExpires: 1, twoFactorEnabled: 1 } }) : null;
        owner = u ? { id: String(u._id), role: u.role, banned: u.banned, banExpires: u.banExpires, twoFactorEnabled: u.twoFactorEnabled } : null;
        const settings = await d.collection<Doc & { _id: string }>(SETTINGS).findOne({ _id: SETTINGS_ID }, { projection: { ottis: 1 } });
        const ottis = settings?.ottis;
        ottisSessionId = ottis !== null && typeof ottis === 'object' ? (ottis as Doc).sessionId : undefined;
        const bound = boundSessionId(record.metadata);
        session = bound ? await d.collection<Doc & { _id: string }>(SESSIONS).findOne({ _id: bound }, { projection: { _id: 1, kind: 1, trust: 1 } }) : null;
      }
      verdict = checkToolsToken(record, owner, { kind: need.kind, required: need.scope, now: at, ottisSessionId, session });
    } catch {
      return { ok: false, reason: 'error' };
    }
    if (!verdict.ok) {
      // A record of another kind (a personal or agent token) is 'unknown': its id is not kept.
      const caller = tokenId && verdict.reason !== 'unknown' ? { tokenId, kind: need.kind } : undefined;
      await refused(verdict.reason, need, at, { why: 'why' in verdict ? verdict.why : undefined, caller });
      return { ok: false, reason: verdict.reason };
    }
    const t = verdict.token;
    const caller: ToolsCaller = { id: t.id, userId: t.userId, kind: t.kind as ToolsKind, scopes: [...t.scopes], sessionId: t.sessionId };
    if (opts.count === false) return { ok: true, caller };
    try {
      const { n, resetMs } = await countHit(db(), `tok:${caller.id}`, at);
      if (n > TOKEN_KINDS[caller.kind].perMinute) {
        await refused('rate-limited', need, at, { caller: { tokenId: caller.id, kind: caller.kind } });
        return { ok: false, reason: 'rate-limited', retryAfterSec: Math.max(1, Math.ceil(resetMs / 1000)) };
      }
      if (n === 1) {
        const scope = Array.isArray(need.scope) ? need.scope.find((s) => caller.scopes.includes(s)) : need.scope;
        await audit({ _id: `token.use:${caller.id}:${minuteIso(at)}`, at: new Date(Math.floor(at / MINUTE_MS) * MINUTE_MS), type: 'token.use', caller: { tokenId: caller.id, kind: caller.kind }, scope });
      }
    } catch {
      return { ok: false, reason: 'error' };
    }
    return { ok: true, caller };
  }

  /** Raises token.loop-expiring once per loop token that expires within 14 days. The marker is written only after the alert is stored, so a lost alert is retried. Never throws. */
  async function checkExpiring(): Promise<number> {
    let raised = 0;
    try {
      const at = now();
      const docs = await db()
        .collection<Doc>(APIKEY)
        .find({ configId: 'loop', enabled: true }, { projection: { _id: 1, configId: 1, enabled: 1, expiresAt: 1 } })
        .limit(100)
        .toArray();
      const records = docs.map((d) => ({ id: String(d._id), configId: d.configId, enabled: d.enabled, expiresAt: d.expiresAt }));
      for (const t of expiringLoopTokens(records, at)) {
        const key = `token.loop-expiring:${t.id}`;
        if (await isMarked(db(), key)) continue;
        if (!(await raise('token.loop-expiring', { tokenId: t.id, kind: 'loop' }))) continue;
        raised += 1;
        await mark(db(), key, t.expiresAt);
        await audit({ _id: `alert:${key}`, at: new Date(at), type: 'alert.raised', alert: 'token.loop-expiring', caller: { tokenId: t.id, kind: 'loop' } });
      }
    } catch {
      console.error('ottis-tools: the loop-token expiry check could not run');
    }
    return raised;
  }

  return { check, checkExpiring, flushDenied };
}

export type TokenGate = ReturnType<typeof createTokenGate>;
