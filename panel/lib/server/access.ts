// Roles, permissions and token scopes (docs/phase-1-g.md §4, §5). Pure: no I/O. Deny by default.
// The role table, scopes and per-kind allowlist live in auth/tokens.js (docs/phase-2b.md §3).
import { isRole, roleHas } from 'ottis/auth/tokens';
import type { Permission, Role } from 'ottis/auth/tokens';

export {
  API_SCOPES,
  GRANTABLE_SCOPES,
  KIND_SCOPES,
  NEVER_GRANTABLE,
  PERMISSIONS,
  RESERVED_SCOPES,
  ROLE_PERMISSIONS,
  ROLES,
  TOOLS_SCOPES,
  isRole,
  isScope,
  roleHas,
  scopesAllowed,
  scopesToStatements,
  statementsToScopes,
} from 'ottis/auth/tokens';
export type { ApiScope, Permission, Role, Scope, ToolsScope } from 'ottis/auth/tokens';

/**
 * Actions that need a TOTP from the last 10 minutes. Approvals use their own single-use code
 * (stepup.ts).
 */
export const CRITICAL_ACTIONS = ['users:manage', 'tokens:create', 'tokens:kill-switch', 'phone:reveal', 'talk:send', 'ottis:stop'] as const;
export type CriticalAction = (typeof CRITICAL_ACTIONS)[number];
export const STEP_UP_MAX_AGE_MS = 10 * 60 * 1000;

/** Absolute session lifetimes per role. */
export const SESSION_TTL_MS: Readonly<Record<Role, number>> = Object.freeze({
  admin: 8 * 60 * 60 * 1000,
  superadmin: 60 * 60 * 1000,
});

/** A step-up is fresh when it happened at most 10 minutes ago (and not in the future). */
export function stepUpFresh(at: Date | null | undefined, now: number): boolean {
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;
  const age = now - at.getTime();
  return age >= -5_000 && age <= STEP_UP_MAX_AGE_MS;
}

export interface SessionFacts {
  userId: string;
  role: unknown;
  banned: unknown;
  twoFactorEnabled: unknown;
  sessionCreatedAt: Date;
  sessionExpiresAt: Date;
}

export type AuthorizeResult =
  | { ok: true; role: Role }
  | { ok: false; reason: 'no-session' | 'bad-role' | 'banned' | 'enroll-2fa' | 'session-too-old' | 'forbidden' | 'step-up' };

/**
 * The server-side decision behind every page, server action and the WebSocket (deny by default).
 * `permission` null means "any signed-in, enrolled user"; `critical` asks for a fresh step-up.
 */
export function authorize(
  facts: SessionFacts | null,
  opts: { permission: Permission | null; critical?: CriticalAction; stepUpAt?: Date | null; now: number; allowUnenrolled?: boolean },
): AuthorizeResult {
  if (!facts) return { ok: false, reason: 'no-session' };
  if (!isRole(facts.role)) return { ok: false, reason: 'bad-role' };
  if (facts.banned === true) return { ok: false, reason: 'banned' };
  const created = facts.sessionCreatedAt.getTime();
  if (Number.isNaN(created) || opts.now - created > SESSION_TTL_MS[facts.role] || opts.now >= facts.sessionExpiresAt.getTime()) {
    return { ok: false, reason: 'session-too-old' };
  }
  if (facts.twoFactorEnabled !== true) return opts.allowUnenrolled ? { ok: true, role: facts.role } : { ok: false, reason: 'enroll-2fa' };
  if (opts.permission !== null && !roleHas(facts.role, opts.permission)) return { ok: false, reason: 'forbidden' };
  if (opts.critical && !stepUpFresh(opts.stepUpAt, opts.now)) return { ok: false, reason: 'step-up' };
  return { ok: true, role: facts.role };
}
