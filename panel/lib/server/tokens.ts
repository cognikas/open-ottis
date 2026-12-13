// API tokens (docs/phase-1-g.md §5; loop and session: docs/phase-2b.md §3): hashed by Better Auth's
// api-key plugin, shown once, prefix ottis_. Scopes must stay within the token kind and the owner's
// role at creation AND at every use.
// The pure checks are the core's (auth/tokens.js); this module adds the panel's store, creation
// plan and views.
import {
  API_KINDS,
  SUPERADMIN_KINDS,
  TOKEN_KINDS,
  TOKEN_PREFIX,
  TOKEN_RE,
  boundSessionId,
  checkLoopBinding,
  checkOwner,
  checkRecord,
  checkSessionBinding,
  checkToken,
  expiringLoopTokens,
  hashToken,
  isTokenFormat,
  isTokenKind,
  scopesAllowed,
  scopesToStatements,
  SESSION_ID_RE,
  tokenScopes,
} from 'ottis/auth/tokens';
import type { ApiScope, ApiTokenKind, Role, Scope, TokenKind } from 'ottis/auth/tokens';

export { TOKEN_RE, hashToken, tokenScopes };

export interface TokenRecord {
  id: string;
  configId: string;
  referenceId: string;
  name: string | null;
  enabled: boolean;
  expiresAt: Date | null;
  permissions: unknown;
  metadata?: unknown;
}

export interface OwnerRecord {
  id: string;
  role: unknown;
  banned: unknown;
  banExpires?: Date | null;
  twoFactorEnabled: unknown;
}

export interface TokenStore {
  /** The stored token with this key hash, or null. */
  byHash(hash: string): Promise<TokenRecord | null>;
  owner(userId: string): Promise<OwnerRecord | null>;
  /** Better Auth's verification: enabled, expiry, the per-token rate limit, last use. */
  consume(key: string, configId: string, scope: Scope): Promise<{ valid: true } | { valid: false; code: string }>;
}

export type TokenDenial = 'malformed' | 'unknown' | 'revoked' | 'expired' | 'owner' | 'scope' | 'rate-limited' | 'error';
export type TokenCheck =
  | { ok: true; token: { id: string; userId: string; kind: ApiTokenKind; scopes: Scope[]; role: Role; purpose: string } }
  | { ok: false; reason: TokenDenial };

/**
 * Checks a presented token for one scope of the panel's API (/api/v1, /ws/alerts); loop and
 * session tokens are 'unknown' here. 'revalidate' re-reads without counting a use.
 */
export async function verifyToken(raw: unknown, required: ApiScope, store: TokenStore, opts: { now?: number; mode?: 'use' | 'revalidate' } = {}): Promise<TokenCheck> {
  const now = opts.now ?? Date.now();
  if (!isTokenFormat(raw)) return { ok: false, reason: 'malformed' };
  try {
    const record = await store.byHash(hashToken(raw));
    if (!record) return { ok: false, reason: 'unknown' };
    // Kind, enabled and expiry before the owner is read.
    const stored = checkRecord(record, { kinds: API_KINDS, now });
    if (!stored.ok) return stored;
    const checked = checkToken(record, await store.owner(record.referenceId), { kinds: API_KINDS, required, now });
    if (!checked.ok) return checked;
    if (opts.mode !== 'revalidate') {
      const used = await store.consume(raw, record.configId, required);
      if (!used.valid) {
        if (used.code === 'RATE_LIMITED' || used.code === 'USAGE_EXCEEDED') return { ok: false, reason: 'rate-limited' };
        if (used.code === 'KEY_EXPIRED') return { ok: false, reason: 'expired' };
        if (used.code === 'KEY_DISABLED') return { ok: false, reason: 'revoked' };
        return { ok: false, reason: 'unknown' };
      }
    }
    return { ok: true, token: checked.token };
  } catch {
    return { ok: false, reason: 'error' };
  }
}

/**
 * Where a token stands now, without using it (docs/phase-2.md §7): 'owner' when its owner is
 * banned, demoted, deleted or without two-factor.
 */
export type TokenStanding = 'active' | 'revoked' | 'expired' | 'unknown' | 'owner';

export function standingOf(record: Pick<TokenRecord, 'configId' | 'referenceId' | 'enabled' | 'expiresAt' | 'permissions'> | null, owner: OwnerRecord | null, now = Date.now()): TokenStanding {
  if (!record) return 'unknown';
  const stored = checkRecord(record, { kinds: API_KINDS, now });
  if (!stored.ok) return stored.reason;
  const held = checkOwner(record, owner, { now });
  return held.ok ? 'active' : held.reason;
}

/** Each kind's longest lifetime, as the refusal says it: "personal 90 days, agent 30 days, …". */
export function lifetimeLimits(): string {
  return (Object.keys(TOKEN_KINDS) as TokenKind[]).map((k) => `${k} ${TOKEN_KINDS[k].maxDays} days`).join(', ');
}

export interface CreateTokenPlan {
  configId: TokenKind;
  name: string;
  expiresIn: number;
  permissions: Record<string, string[]>;
  metadata: Record<string, unknown>;
}

export interface CreateTokenInput {
  kind: TokenKind;
  purpose: string;
  scopes: readonly string[];
  expiresInDays: number;
  /** A session token's sessions document; only for that kind. */
  sessionId?: string;
}

/** What creation needs to know besides the request (read by token-service.ts). */
export interface PlanContext {
  /** Purposes of the creator's active tokens: one purpose per token. */
  activePurposes: readonly string[];
  /** Active loop tokens now, any owner (loop only: one at a time). */
  activeLoopTokens?: number;
  /**
   * The sessions document the token binds to: input.sessionId's for a session token, Ottis's
   * own for a loop token.
   */
  session?: unknown;
  /** settings.ottis.sessionId now (both kinds: a loop token is bound to it, a session token never). */
  ottisSessionId?: unknown;
}

export type PlanRefusal =
  | 'kind'
  | 'lifetime'
  | 'owner-role'
  | 'no-scopes'
  | 'duplicate-scope'
  | 'reserved-scope'
  | 'not-grantable'
  | 'kind-scope'
  | 'beyond-role'
  | 'purpose'
  | 'purpose-taken'
  | 'session-unexpected'
  | 'session-required'
  | 'session-binding'
  | 'session-ottis'
  | 'ottis-session'
  | 'loop-active';

/**
 * Checks a creation request against the kind's limits, scopes (named, no wildcard) and the
 * owner's role, and for loop and session tokens the tools' binding checks; returns what to
 * store.
 */
export function planToken(role: Role, input: CreateTokenInput, ctx: PlanContext): { ok: true; plan: CreateTokenPlan } | { ok: false; why: PlanRefusal } {
  if (!isTokenKind(input.kind)) return { ok: false, why: 'kind' };
  const kind = input.kind;
  if ((SUPERADMIN_KINDS as readonly string[]).includes(kind) && role !== 'superadmin') return { ok: false, why: 'beyond-role' };
  const limits = TOKEN_KINDS[kind];
  if (!Number.isInteger(input.expiresInDays) || input.expiresInDays < 1 || input.expiresInDays > limits.maxDays) return { ok: false, why: 'lifetime' };
  const allowed = scopesAllowed(role, input.scopes, kind);
  if (!allowed.ok) return { ok: false, why: allowed.why };
  const purpose = input.purpose.trim();
  if (purpose.length < 3) return { ok: false, why: 'purpose' };
  if (ctx.activePurposes.some((p) => p.toLowerCase() === purpose.toLowerCase())) return { ok: false, why: 'purpose-taken' };

  let sessionId: string | null = null;
  const live = { ottisSessionId: ctx.ottisSessionId, session: ctx.session ?? null };
  if (kind === 'session') {
    if (typeof input.sessionId !== 'string' || !SESSION_ID_RE.test(input.sessionId)) return { ok: false, why: 'session-required' };
    const bound = checkSessionBinding({ configId: 'session', metadata: { sessionId: input.sessionId } }, live);
    if (!bound.ok) return { ok: false, why: bound.why === 'ottis' ? 'session-ottis' : bound.why === 'settings' ? 'ottis-session' : 'session-binding' };
    sessionId = bound.sessionId;
  } else if (input.sessionId !== undefined) {
    return { ok: false, why: 'session-unexpected' };
  }
  if (kind === 'loop') {
    const bound = checkLoopBinding({ configId: 'loop', metadata: { sessionId: ctx.ottisSessionId } }, live);
    if (!bound.ok) return { ok: false, why: 'ottis-session' };
    if (ctx.activeLoopTokens !== 0) return { ok: false, why: 'loop-active' };
    sessionId = bound.sessionId;
  }

  // scopesAllowed passed: every scope is grantable.
  const scopes = [...(input.scopes as Scope[])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
  return {
    ok: true,
    plan: {
      configId: kind,
      name: purpose,
      expiresIn: input.expiresInDays * 86400,
      permissions: scopesToStatements(scopes),
      metadata: {
        kind,
        scopes,
        ...(kind === 'agent' ? { dailyProposeCap: TOKEN_KINDS.agent.dailyProposeCap } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    },
  };
}

/** What a token list shows: never the key or its hash. */
export interface TokenView {
  id: string;
  kind: string;
  purpose: string;
  start: string;
  scopes: string[];
  ownerId: string;
  /** The sessions document a loop or session token is bound to. */
  sessionId: string | null;
  createdAt: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  status: 'active' | 'revoked' | 'expired';
}

/**
 * Loop tokens in a list that expire within 14 days (expiringLoopTokens), for the tokens page's
 * notice.
 */
export function expiringLoopViews(views: readonly TokenView[], now = Date.now()): { id: string; purpose: string; daysLeft: number }[] {
  const byId = new Map(views.map((v) => [v.id, v]));
  const records = views.map((v) => ({ id: v.id, configId: v.kind, enabled: v.status !== 'revoked', expiresAt: v.expiresAt ? new Date(v.expiresAt) : null }));
  return expiringLoopTokens(records, now).map((e) => ({ id: e.id, purpose: byId.get(e.id)?.purpose ?? '', daysLeft: e.daysLeft }));
}

export function tokenView(doc: Record<string, unknown>, now = Date.now()): TokenView {
  const date = (v: unknown) => (v instanceof Date ? v : typeof v === 'string' ? new Date(v) : null);
  const expiresAt = date(doc.expiresAt);
  const status = doc.enabled !== true ? 'revoked' : expiresAt && expiresAt.getTime() <= now ? 'expired' : 'active';
  const start = typeof doc.start === 'string' ? doc.start.slice(0, TOKEN_PREFIX.length + 4) : TOKEN_PREFIX;
  const kind = String(doc.configId);
  return {
    id: String(doc.id),
    kind,
    purpose: typeof doc.name === 'string' ? doc.name : '',
    start: `${start}…`,
    scopes: tokenScopes(doc.permissions),
    ownerId: String(doc.referenceId),
    sessionId: kind === 'loop' || kind === 'session' ? boundSessionId(doc.metadata) : null,
    createdAt: (date(doc.createdAt) ?? new Date(0)).toISOString(),
    expiresAt: expiresAt ? expiresAt.toISOString() : null,
    lastUsedAt: date(doc.lastRequest)?.toISOString() ?? null,
    status,
  };
}
