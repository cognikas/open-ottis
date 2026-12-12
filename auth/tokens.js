// The token core (docs/phase-2b.md §3; docs/phase-1-g.md §5): the pure part of token verification, shared
// by the panel and the tools service. No I/O: a caller looks the token up by its hash, reads its owner (and a
// session token's session document), then asks this module. Deny by default.
// Every scope must be within the owner's role at creation AND at every use (a demoted owner's tokens stop at once).
// Panel API: checkToken (refuses loop and session tokens). Tools service: loop and session tokens ONLY via
// checkToolsToken, so none is accepted without its binding. Creation runs checkSessionBinding / checkLoopBinding.
import { createHash } from 'node:crypto';

const freeze = (list) => Object.freeze([...list]);
const DAY_MS = 24 * 60 * 60 * 1000;

export const TOKEN_PREFIX = 'ottis_';
export const TOKEN_LENGTH = 64;
export const TOKEN_RE = new RegExp(`^${TOKEN_PREFIX}[A-Za-z]{${TOKEN_LENGTH}}$`);
/** A sessions document id. */
export const SESSION_ID_RE = /^session:[a-z0-9]+(?:-[a-z0-9]+)*$/;

// --- Roles, permissions and scopes -------------------------------------------------------------

export const ROLES = freeze(['admin', 'superadmin']);

/** The panel's API scopes (/api/v1 and /ws/alerts): the only scopes personal and agent tokens hold. */
export const API_SCOPES = freeze(['policy:read', 'engine:ask', 'alerts:subscribe', 'rules:propose']);
/** The tools service's scopes. */
export const TOOLS_SCOPES = freeze(['tools:loop', 'tools:ask-carlos', 'tools:relay']);

export const PERMISSIONS = freeze([
  'policy:read',
  'engine:ask',
  'alerts:subscribe',
  'alerts:view',
  'tokens:own',
  'sessions:revoke-own',
  'rules:propose',
  'security:view',
  'tokens:revoke-any',
  'tokens:kill-switch',
  'users:manage',
  'phone:reveal',
  'rules:approve',
  ...TOOLS_SCOPES,
]);

const ADMIN = ['policy:read', 'engine:ask', 'alerts:subscribe', 'alerts:view', 'tokens:own', 'sessions:revoke-own', 'rules:propose'];

export const ROLE_PERMISSIONS = Object.freeze({
  admin: freeze(ADMIN),
  // the tools:* scopes are the superadmin's alone
  superadmin: freeze([...ADMIN, 'security:view', 'tokens:revoke-any', 'tokens:kill-switch', 'users:manage', 'phone:reveal', 'rules:approve', ...TOOLS_SCOPES]),
});

/** Scopes a token may hold. */
export const GRANTABLE_SCOPES = freeze([...API_SCOPES, ...TOOLS_SCOPES]);
/** Defined for a later stage, refused at creation until then. */
export const RESERVED_SCOPES = freeze([]);
/** Never on any token, whatever the owner's role. */
export const NEVER_GRANTABLE = freeze([
  'rules:approve',
  'users:manage',
  'tokens:own',
  'tokens:revoke-any',
  'tokens:kill-switch',
  'phone:reveal',
  'security:view',
  'sessions:revoke-own',
  'alerts:view',
]);

// --- Kinds ---------------------------------------------------------------------------------------

/** Limits per kind: days for lifetimes, requests a minute. */
export const TOKEN_KINDS = Object.freeze({
  personal: Object.freeze({ defaultDays: 30, maxDays: 90, perMinute: 60 }),
  agent: Object.freeze({ defaultDays: 30, maxDays: 30, perMinute: 30, dailyProposeCap: 20 }),
  // Ottis's own loop: one active at a time, rotated by hand
  loop: Object.freeze({ defaultDays: 90, maxDays: 90, perMinute: 240, expiryAlertDays: 14 }),
  // a Claude session, bound to one sessions document
  session: Object.freeze({ defaultDays: 30, maxDays: 30, perMinute: 30 }),
});

/** The scopes each kind may hold: personal and agent never hold a tools:* scope, and the reverse. */
export const KIND_SCOPES = Object.freeze({
  personal: API_SCOPES,
  agent: API_SCOPES,
  loop: freeze(['tools:loop']),
  session: freeze(['tools:ask-carlos', 'tools:relay']),
});

/** Kinds the panel's /api/v1 and /ws/alerts accept. */
export const API_KINDS = freeze(['personal', 'agent']);
/** Kinds the tools service accepts. */
export const TOOLS_KINDS = freeze(['loop', 'session']);
/** Kinds only a superadmin may create. */
export const SUPERADMIN_KINDS = freeze(['loop', 'session']);
/** Kinds the kill switch disables (personal tokens are not touched). */
export const KILL_SWITCH_KINDS = freeze(['agent', 'loop', 'session']);
/** The sessions documents a session token may be bound to: these kinds, trust internal-session. */
export const BINDABLE_SESSION_KINDS = freeze(['claude-code', 'agent']);
export const BINDABLE_SESSION_TRUST = 'internal-session';

const has = (list, v) => typeof v === 'string' && list.includes(v);

export const isRole = (v) => has(ROLES, v);
export const isScope = (v) => has(GRANTABLE_SCOPES, v);
export const isTokenKind = (v) => typeof v === 'string' && Object.hasOwn(TOKEN_KINDS, v);

export function roleHas(role, permission) {
  return isRole(role) && ROLE_PERMISSIONS[role].includes(permission);
}

/**
 * Whether a set of scopes is allowed on a token of this kind whose owner has this role, now. Called at creation and on every use.
 */
export function scopesAllowed(role, scopes, kind, table = ROLE_PERMISSIONS) {
  if (!isRole(role)) return { ok: false, why: 'owner-role' };
  if (!isTokenKind(kind)) return { ok: false, why: 'kind' };
  if (!Array.isArray(scopes) || scopes.length === 0) return { ok: false, why: 'no-scopes' };
  if (new Set(scopes).size !== scopes.length) return { ok: false, why: 'duplicate-scope' };
  for (const s of scopes) {
    if (!isScope(s)) return { ok: false, why: RESERVED_SCOPES.includes(s) ? 'reserved-scope' : 'not-grantable' };
    if (!KIND_SCOPES[kind].includes(s)) return { ok: false, why: 'kind-scope' };
    if (!table[role]?.includes(s)) return { ok: false, why: 'beyond-role' };
  }
  return { ok: true };
}

/** 'policy:read' -> Better Auth's statements form {policy: ['read']}. */
export function scopesToStatements(scopes) {
  const out = {};
  for (const s of scopes) {
    const [resource, action] = s.split(':');
    (out[resource] ??= []).push(action);
  }
  return out;
}

/** Better Auth's statements -> scopes; anything odd gives none. */
export function statementsToScopes(statements) {
  if (statements === null || typeof statements !== 'object' || Array.isArray(statements)) return [];
  const out = [];
  for (const [resource, actions] of Object.entries(statements)) {
    if (!Array.isArray(actions)) return [];
    for (const a of actions) out.push(`${resource}:${String(a)}`);
  }
  return out;
}

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** The token's scopes from its stored permissions (a JSON string in Mongo, an object through Better Auth). */
export const tokenScopes = (permissions) => statementsToScopes(parseJson(permissions));

/** The token's stored metadata as a plain object, or null. */
export function tokenMetadata(metadata) {
  const m = parseJson(metadata);
  return m !== null && typeof m === 'object' && !Array.isArray(m) ? m : null;
}

/** The sessions document id a loop or session token is bound to, or null. */
export function boundSessionId(metadata) {
  const id = tokenMetadata(metadata)?.sessionId;
  return typeof id === 'string' && SESSION_ID_RE.test(id) ? id : null;
}

// --- Verification --------------------------------------------------------------------------------

/** The format check, before any lookup: ottis_ + 64 letters, a string. */
export const isTokenFormat = (raw) => typeof raw === 'string' && TOKEN_RE.test(raw);

/** The stored form of a key: SHA-256, base64url without padding (Better Auth's defaultKeyHasher). */
export function hashToken(raw) {
  if (typeof raw !== 'string') throw new TypeError('a token is a string');
  return createHash('sha256').update(raw, 'utf8').digest('base64url');
}

const ms = (d) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.getTime() : null);

/** An owner who may hold tokens now: a known role, two-factor enrolled, not banned (or the ban ran out). */
export function ownerActive(owner, now) {
  if (!owner || typeof owner !== 'object' || !isRole(owner.role) || owner.twoFactorEnabled !== true) return false;
  if (owner.banned === true) {
    const until = ms(owner.banExpires) ?? Infinity;
    if (until > now) return false;
  }
  return true;
}

const ALL_KINDS = freeze(Object.keys(TOKEN_KINDS));
const isSessionId = (v) => typeof v === 'string' && SESSION_ID_RE.test(v);
const apiOnly = (kinds) => (Array.isArray(kinds) ? kinds.filter((k) => API_KINDS.includes(k)) : []);

/** The record alone: one of `kinds`, enabled, not expired (the same rule for every caller). */
function recordState(record, kinds, now) {
  if (!record || typeof record !== 'object' || !isTokenKind(record.configId) || !kinds.includes(record.configId)) return { ok: false, reason: 'unknown' };
  if (record.enabled !== true) return { ok: false, reason: 'revoked' };
  // personal and agent tokens may have no expiry; a loop or session token must have one
  if (record.expiresAt === null && !TOOLS_KINDS.includes(record.configId)) return { ok: true };
  const at = ms(record.expiresAt);
  if (at === null || at <= now) return { ok: false, reason: 'expired' };
  return { ok: true };
}

/** The owner the record names, active now, and the stored scopes allowed for the kind and role. */
function ownerState(record, owner, now) {
  if (!ownerActive(owner, now) || owner.id == null || String(owner.id) !== String(record.referenceId)) return { ok: false, reason: 'owner' };
  const scopes = tokenScopes(record.permissions);
  if (!scopesAllowed(owner.role, scopes, record.configId).ok) return { ok: false, reason: 'owner' };
  return { ok: true, scopes };
}

/** `required`: one scope, or a list of which any one will do; null asks for none. */
function holds(scopes, required) {
  if (required === null) return true;
  const any = Array.isArray(required) ? required : [required];
  return any.length > 0 && any.some((s) => scopes.includes(s));
}

// scopesAllowed passed, so every scope is grantable.
const verifiedToken = (record, owner, scopes) => ({
  id: String(record.id),
  userId: String(owner.id),
  kind: record.configId,
  scopes,
  role: owner.role,
  purpose: typeof record.name === 'string' ? record.name : '',
});

/** A panel API token's record, before its owner is read: reasons 'unknown', 'revoked', 'expired'. */
export function checkRecord(record, { kinds = API_KINDS, now }) {
  return recordState(record, apiOnly(kinds), now);
}

/** A panel API token's owner: active, and the stored scopes still allowed. Reasons: 'unknown', 'owner'. */
export function checkOwner(record, owner, { now }) {
  if (!record || typeof record !== 'object' || !API_KINDS.includes(record.configId)) return { ok: false, reason: 'unknown' };
  const state = ownerState(record, owner, now);
  return state.ok ? { ok: true } : state;
}

/**
 * A panel API token for one use: checkRecord, checkOwner and the required scope (null: none).
 * Reasons: 'unknown', 'revoked', 'expired', 'owner', 'scope'.
 */
export function checkToken(record, owner, { kinds = API_KINDS, required = null, now }) {
  const stored = recordState(record, apiOnly(kinds), now);
  if (!stored.ok) return stored;
  const state = ownerState(record, owner, now);
  if (!state.ok) return state;
  if (!holds(state.scopes, required)) return { ok: false, reason: 'scope' };
  return { ok: true, token: verifiedToken(record, owner, state.scopes) };
}

/**
 * The tools service's only check of a loop or session token: record, owner, scopes, required scope (one, or a
 * list of which any one will do), and the binding against the live data. Reasons: 'unknown', 'revoked',
 * 'expired', 'owner', 'scope', 'binding' (with `why`). Throws a TypeError on a call that cannot be right.
 */
export function checkToolsToken(record, owner, { kind, required, now, ottisSessionId, session }) {
  if (!TOOLS_KINDS.includes(kind)) throw new TypeError('checkToolsToken: kind must be loop or session');
  if (required == null || (Array.isArray(required) && required.length === 0)) throw new TypeError('checkToolsToken: a required scope is needed');
  const stored = recordState(record, [kind], now);
  if (!stored.ok) return stored;
  const state = ownerState(record, owner, now);
  if (!state.ok) return state;
  if (!holds(state.scopes, required)) return { ok: false, reason: 'scope' };
  const bound = kind === 'loop' ? checkLoopBinding(record, { ottisSessionId, session }) : checkSessionBinding(record, { ottisSessionId, session });
  if (!bound.ok) return { ok: false, reason: 'binding', why: bound.why };
  return { ok: true, token: { ...verifiedToken(record, owner, state.scopes), sessionId: bound.sessionId } };
}

/**
 * A session token's binding, checked at creation and on every use against the live data.
 * Refusals: 'token-kind', 'no-binding', 'settings' (fails closed), 'ottis', 'missing', 'id', 'kind', 'trust'.
 */
export function checkSessionBinding(record, { ottisSessionId, session } = {}) {
  if (!record || record.configId !== 'session') return { ok: false, why: 'token-kind' };
  const id = boundSessionId(record.metadata);
  if (!id) return { ok: false, why: 'no-binding' };
  if (!isSessionId(ottisSessionId)) return { ok: false, why: 'settings' };
  if (id === ottisSessionId) return { ok: false, why: 'ottis' };
  if (!session || typeof session !== 'object') return { ok: false, why: 'missing' };
  if (session._id !== id) return { ok: false, why: 'id' };
  if (!has(BINDABLE_SESSION_KINDS, session.kind)) return { ok: false, why: 'kind' };
  if (session.trust !== BINDABLE_SESSION_TRUST) return { ok: false, why: 'trust' };
  return { ok: true, sessionId: id };
}

/**
 * A loop token's binding, checked at creation and on every use: bound to Ottis's own session as settings say now.
 * Refusals: 'token-kind', 'no-binding', 'settings', 'id', 'missing', 'kind'.
 */
export function checkLoopBinding(record, { ottisSessionId, session } = {}) {
  if (!record || record.configId !== 'loop') return { ok: false, why: 'token-kind' };
  const id = boundSessionId(record.metadata);
  if (!id) return { ok: false, why: 'no-binding' };
  if (!isSessionId(ottisSessionId)) return { ok: false, why: 'settings' };
  if (ottisSessionId !== id) return { ok: false, why: 'id' };
  if (!session || typeof session !== 'object') return { ok: false, why: 'missing' };
  if (session._id !== id) return { ok: false, why: 'id' };
  if (session.kind !== 'ottis') return { ok: false, why: 'kind' };
  return { ok: true, sessionId: id };
}

/** Whether a stored token counts as active now (any kind; a loop or session token without an expiry is not). */
export function isActive(record, now) {
  return recordState(record, ALL_KINDS, now).ok;
}

/**
 * Loop tokens that expire within `days` and have not expired yet: each gets the 'token.loop-expiring' alert.
 */
export function expiringLoopTokens(records, now, days = TOKEN_KINDS.loop.expiryAlertDays) {
  const until = now + days * DAY_MS;
  const out = [];
  for (const r of records ?? []) {
    if (!r || r.configId !== 'loop' || r.enabled !== true) continue;
    const at = ms(r.expiresAt);
    if (at === null || at <= now || at > until) continue;
    out.push({ id: String(r.id), expiresAt: new Date(at), daysLeft: Math.ceil((at - now) / DAY_MS) });
  }
  return out;
}
