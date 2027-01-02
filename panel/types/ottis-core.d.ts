// Types for the parts of the Ottis core (plain JS) the panel uses. Loose on purpose.

declare module 'ottis/rules' {
  type Doc = Record<string, unknown> & { _id: string };
  export interface Decision {
    verdict: 'allow' | 'ask' | 'deny';
    ruleId: string;
    reason: string;
    obligations: unknown[];
    trace: { ruleId: string; priority: number; effect: string; matched: boolean; why?: string }[];
  }
  export function decide(request: unknown, ruleset: { rules: unknown[] }): Decision;
  export function defaultRules(action?: string): Doc[];
  export function isGrantActive(grant: unknown, now: string | Date): boolean;
  export function resolveActor(identity: unknown, directory: unknown): Record<string, unknown> & { kind: string; trust: string; channel: string };
  export function wakeRequest(input: unknown, directory: unknown, now: string): Record<string, unknown>;
  export function deliverRequest(input: unknown, directory: unknown, now: string): Record<string, unknown>;
  export function relayRequest(input: unknown, directory: unknown, now: string): Record<string, unknown>;
  export function sendRequest(input: unknown, directory: unknown, now: string): Record<string, unknown>;
  export function messageKey(id: unknown): string | null;
  export function evaluate(cond: unknown, request: unknown, ruleId?: string): { ok: boolean; why: string };
  export function buildDirectory(docs: unknown): unknown;
  export function validateDoc(entity: string, doc: unknown): string[];
}

declare module 'ottis/rules/facts' {
  export function chatTarget(chat: unknown, ref: unknown, directory: unknown, now: string): Record<string, unknown>;
  export function localHour(now: string, directory: unknown): number;
}

declare module 'ottis/db/load-policy' {
  import type { Db } from 'mongodb';
  export function loadPolicy(db: Db): Promise<{ ruleset: { version: string; rules: (Record<string, unknown> & { _id: string })[] }; directory: unknown }>;
}

declare module 'ottis/db/collections' {
  export const COLLECTIONS: Record<string, string>;
  export const POLICY_META: 'policy_meta';
  export const POLICY_APPLIED: 'policy_applied';
  export const POLICY_VERSION_ID: 'version';
}

declare module 'ottis/db/policy-write' {
  import type { ClientSession, Db, MongoClient } from 'mongodb';
  type Doc = Record<string, unknown> & { _id: string };
  export interface WriteOp {
    id: string;
    filter: Record<string, unknown>;
    update: Record<string, unknown>;
    upsert: boolean;
  }
  export interface PolicyVersion {
    _id: 'version';
    n: number;
    at: string;
    by: { kind: 'migration' | 'seed' | 'proposal'; id?: string };
  }
  export interface AppliedRecord {
    _id: string;
    at: Date;
    version: number;
  }
  export type WriteRefusal = 'already-applied' | 'blocked' | 'database-changed' | 'not-matched' | 'version-missing';
  export const REFUSALS: readonly WriteRefusal[];
  export class PolicyWriteRefused extends Error {
    readonly code: WriteRefusal;
    readonly detail: string | null;
  }
  export function readStored(db: Db, collections: readonly string[], session?: ClientSession): Promise<Record<string, Doc[]>>;
  export function readVersion(db: Db, session?: ClientSession): Promise<PolicyVersion | null>;
  export function readApplied(db: Db, proposalId: string, session?: ClientSession): Promise<AppliedRecord | null>;
  export function writePolicy(
    client: MongoClient,
    dbName: string,
    input: {
      collections: readonly string[];
      expected: Record<string, WriteOp[]>;
      recheck: (stored: Record<string, Doc[]>, version: PolicyVersion, ctx: { applied: boolean }) => Promise<{ ops: Record<string, WriteOp[]>; blockers: string[] }>;
      by: { kind: 'seed' } | { kind: 'proposal'; id: string };
      now?: string;
    },
  ): Promise<{ counts: Record<string, number>; version: number }>;
}

declare module 'ottis/policy/proposals' {
  import type { WriteOp } from 'ottis/db/policy-write';
  type Doc = Record<string, unknown> & { _id: string };
  export type Op = 'create' | 'update';
  export type Change = { doc: Record<string, unknown> } | { set?: Record<string, unknown>; unset?: string[] };
  export interface ProposalInput {
    op: Op;
    collection: string;
    docId: string;
    change: Change;
    base?: string | null;
  }
  export interface VerdictRow {
    check: string;
    target: string;
    before: { verdict: string; ruleId: string } | null;
    after: { verdict: string; ruleId: string } | null;
  }
  export interface Verdicts {
    ok: boolean;
    error?: string;
    at?: string;
    total?: number;
    changed?: VerdictRow[];
    more?: number;
  }
  export interface Checks {
    ok: boolean;
    ruleset: string[];
    directory: { ok: boolean; error?: string };
    problems: { added: { kind: string; [k: string]: unknown }[]; existing: number; failClosed?: { kind: string; [k: string]: unknown }[] };
    loader: { ok: boolean; error?: string; version?: string };
  }
  export interface Review {
    at: string;
    schema: { ok: boolean };
    checks: Checks;
    widening: string[];
    /** Fields of the change that reach a model's prompt (PROMPT_FIELDS); absent on reviews stored before the flag. */
    prompt?: string[];
    diff: { path: string; before?: unknown; after?: unknown }[];
    verdicts: Verdicts;
  }
  export type CheckResult =
    | { ok: false; code: string; detail?: string; review?: Review }
    | { ok: true; current: Doc | null; next: Doc; base: string | null; baseDigest: string | null; review: Review };
  export interface StoredProposal {
    _id: string;
    op: Op;
    collection: string;
    docId: string;
    change: Change;
    base: string | null;
    baseDigest: string | null;
  }
  export interface CheckOptions {
    now: string;
    digestKey: Uint8Array | string;
    defaults?: Doc[];
  }
  export const POLICY_COLLECTIONS: readonly string[];
  export const STATUSES: readonly string[];
  export const OPEN_STATUSES: readonly string[];
  export const PENDING_DAYS: number;
  export const REASON_MAX: number;
  export const FORBIDDEN_FIELDS: readonly string[];
  export const FORBIDDEN_BY_COLLECTION: Readonly<Record<string, readonly string[]>>;
  export const RUNTIME_MAINTAINED: Readonly<Record<string, readonly string[]>>;
  export const PROMPT_FIELDS: Readonly<Record<string, readonly string[]>>;
  export const REFUSAL_CODES: readonly string[];
  export function hasField(collection: string, field: string): boolean;
  export function docDigest(collection: string, doc: unknown, key: Uint8Array | string): string;
  export function hasHiddenCharacters(s: string): boolean;
  export function isMaskText(s: string): boolean;
  export function checkReason(reason: unknown): 'bad-reason' | null;
  export function changedDoc(op: Op, collection: string, docId: string, change: Change, current: Doc | null, now: string): Doc;
  export function mergeOne(stored: Record<string, Doc[]>, collection: string, next: Doc): Record<string, Doc[]>;
  export function extraWidening(collection: string, stored: Doc | null, next: Doc): string[];
  export function widening(op: Op, collection: string, stored: Doc | null, next: Doc): string[];
  export function promptFlags(collection: string, stored: Doc | null, next: Doc): string[];
  export function endsGrantOnly(op: Op, collection: string, stored: Doc | null, next: Doc): boolean;
  export function compareVerdicts(before: unknown, after: unknown): Verdicts;
  export function checkProposal(input: ProposalInput, stored: Record<string, Doc[]>, opts: CheckOptions): Promise<CheckResult>;
  export function reviewForStorage(review: Review): Review;
  export function applyOps(proposal: StoredProposal, current: Doc | null, now: string): Record<string, WriteOp[]>;
  export function recheckApply(
    proposal: StoredProposal,
    stored: Record<string, Doc[]>,
    ctx: { applied: boolean } | null,
    opts: CheckOptions,
  ): Promise<{ ops: Record<string, WriteOp[]>; blockers: string[]; widening?: string[] }>;
}

// The token core (auth/tokens.js). Checked against the module's lists by tests/auth/tokens.test.js.
declare module 'ottis/auth/tokens' {
  export type Role = 'admin' | 'superadmin';
  export type ApiScope = 'policy:read' | 'engine:ask' | 'alerts:subscribe' | 'rules:propose';
  export type ToolsScope = 'tools:loop' | 'tools:ask-carlos' | 'tools:relay';
  export type Scope = 'policy:read' | 'engine:ask' | 'alerts:subscribe' | 'rules:propose' | 'tools:loop' | 'tools:ask-carlos' | 'tools:relay';
  export type Permission =
    | 'policy:read'
    | 'engine:ask'
    | 'alerts:subscribe'
    | 'alerts:view'
    | 'tokens:own'
    | 'sessions:revoke-own'
    | 'rules:propose'
    | 'security:view'
    | 'tokens:revoke-any'
    | 'tokens:kill-switch'
    | 'users:manage'
    | 'phone:reveal'
    | 'rules:approve'
    | 'tools:loop'
    | 'tools:ask-carlos'
    | 'tools:relay';
  export type TokenKind = 'personal' | 'agent' | 'loop' | 'session';
  export type ApiTokenKind = 'personal' | 'agent';
  export type ToolsTokenKind = 'loop' | 'session';
  export type TokenDenial = 'unknown' | 'revoked' | 'expired' | 'owner' | 'scope';
  export type BindingRefusal = 'token-kind' | 'no-binding' | 'settings' | 'ottis' | 'missing' | 'id' | 'kind' | 'trust';
  /** The live data a binding is checked against: settings.ottis.sessionId and the bound sessions document. */
  export interface BindingInput {
    ottisSessionId?: unknown;
    session?: unknown;
  }

  /** A token as stored (Better Auth's apikey), read by the caller. */
  export interface StoredToken {
    id: unknown;
    configId: unknown;
    referenceId: unknown;
    name?: unknown;
    enabled: unknown;
    expiresAt: unknown;
    permissions: unknown;
    metadata?: unknown;
  }
  export interface TokenOwner {
    id: unknown;
    role: unknown;
    banned: unknown;
    banExpires?: unknown;
    twoFactorEnabled: unknown;
  }
  export interface VerifiedToken<K extends TokenKind = TokenKind> {
    id: string;
    userId: string;
    kind: K;
    scopes: Scope[];
    role: Role;
    purpose: string;
  }
  export type CheckResult<K extends TokenKind = TokenKind> = { ok: true; token: VerifiedToken<K> } | { ok: false; reason: TokenDenial };
  export type ToolsCheckResult<K extends ToolsTokenKind = ToolsTokenKind> =
    | { ok: true; token: VerifiedToken<K> & { sessionId: string } }
    | { ok: false; reason: TokenDenial }
    | { ok: false; reason: 'binding'; why: BindingRefusal };
  export type ScopesResult = { ok: true } | { ok: false; why: 'owner-role' | 'kind' | 'no-scopes' | 'duplicate-scope' | 'reserved-scope' | 'not-grantable' | 'kind-scope' | 'beyond-role' };
  export type BindingResult = { ok: true; sessionId: string } | { ok: false; why: BindingRefusal };

  export const TOKEN_PREFIX: 'ottis_';
  export const TOKEN_LENGTH: 64;
  export const TOKEN_RE: RegExp;
  export const SESSION_ID_RE: RegExp;
  export const ROLES: readonly Role[];
  export const API_SCOPES: readonly ApiScope[];
  export const TOOLS_SCOPES: readonly ToolsScope[];
  export const PERMISSIONS: readonly Permission[];
  export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>>;
  export const GRANTABLE_SCOPES: readonly Scope[];
  export const RESERVED_SCOPES: readonly string[];
  export const NEVER_GRANTABLE: readonly Permission[];
  export const TOKEN_KINDS: {
    readonly personal: { readonly defaultDays: number; readonly maxDays: number; readonly perMinute: number };
    readonly agent: { readonly defaultDays: number; readonly maxDays: number; readonly perMinute: number; readonly dailyProposeCap: number };
    readonly loop: { readonly defaultDays: number; readonly maxDays: number; readonly perMinute: number; readonly expiryAlertDays: number };
    readonly session: { readonly defaultDays: number; readonly maxDays: number; readonly perMinute: number };
  };
  export const KIND_SCOPES: Readonly<Record<TokenKind, readonly Scope[]>>;
  export const API_KINDS: readonly ApiTokenKind[];
  export const TOOLS_KINDS: readonly ToolsTokenKind[];
  export const SUPERADMIN_KINDS: readonly ToolsTokenKind[];
  export const KILL_SWITCH_KINDS: readonly TokenKind[];
  export const BINDABLE_SESSION_KINDS: readonly string[];
  export const BINDABLE_SESSION_TRUST: 'internal-session';

  export function isRole(v: unknown): v is Role;
  export function isScope(v: unknown): v is Scope;
  export function isTokenKind(v: unknown): v is TokenKind;
  export function roleHas(role: unknown, permission: Permission): boolean;
  export function scopesAllowed(role: unknown, scopes: readonly unknown[], kind: unknown, table?: Readonly<Record<Role, readonly Permission[]>>): ScopesResult;
  export function scopesToStatements(scopes: readonly Scope[]): Record<string, string[]>;
  export function statementsToScopes(statements: unknown): string[];
  export function tokenScopes(permissions: unknown): string[];
  export function tokenMetadata(metadata: unknown): Record<string, unknown> | null;
  export function boundSessionId(metadata: unknown): string | null;
  export function isTokenFormat(raw: unknown): raw is string;
  export function hashToken(raw: string): string;
  export function ownerActive(owner: TokenOwner | null | undefined, now: number): boolean;
  /** Panel API tokens only (personal, agent): loop and session tokens are 'unknown'. */
  export function checkRecord(
    record: Pick<StoredToken, 'configId' | 'enabled' | 'expiresAt'> | null | undefined,
    opts: { kinds?: readonly ApiTokenKind[]; now: number },
  ): { ok: true } | { ok: false; reason: 'unknown' | 'revoked' | 'expired' };
  /** Panel API tokens only (personal, agent): loop and session tokens are 'unknown'. */
  export function checkOwner(
    record: Pick<StoredToken, 'configId' | 'referenceId' | 'permissions'> | null | undefined,
    owner: TokenOwner | null | undefined,
    opts: { now: number },
  ): { ok: true } | { ok: false; reason: 'unknown' | 'owner' };
  /** Panel API tokens only (personal, agent): loop and session tokens are 'unknown'. */
  export function checkToken<K extends ApiTokenKind = ApiTokenKind>(
    record: StoredToken | null | undefined,
    owner: TokenOwner | null | undefined,
    opts: { kinds?: readonly K[]; required?: Scope | readonly Scope[] | null; now: number },
  ): CheckResult<K>;
  /** The tools service's only check of a loop or session token, binding included. */
  export function checkToolsToken<K extends ToolsTokenKind>(
    record: StoredToken | null | undefined,
    owner: TokenOwner | null | undefined,
    opts: BindingInput & { kind: K; required: Scope | readonly Scope[]; now: number },
  ): ToolsCheckResult<K>;
  export function checkSessionBinding(record: { configId: unknown; metadata?: unknown } | null | undefined, input?: BindingInput): BindingResult;
  export function checkLoopBinding(record: { configId: unknown; metadata?: unknown } | null | undefined, input?: BindingInput): BindingResult;
  export function isActive(record: { configId: unknown; enabled: unknown; expiresAt: unknown } | null | undefined, now: number): boolean;
  export function expiringLoopTokens(
    records: readonly { id: unknown; configId: unknown; enabled: unknown; expiresAt: unknown }[] | null | undefined,
    now: number,
    days?: number,
  ): { id: string; expiresAt: Date; daysLeft: number }[];
}

declare module 'ottis/scripts/lib/env' {
  export function parseEnv(text: string): Record<string, string>;
  export function readEnv(path: string | URL, keys: readonly string[]): Record<string, string>;
}

declare module 'ottis/http/guard' {
  export const MAX_API_BODY: number;
  export function isAllowedHost(host: unknown, allowlist: readonly string[]): boolean;
  export function isApiPath(url: string, prefix?: string): boolean;
  export function baseSecurityHeaders(): Record<string, string>;
}

declare module 'ottis/http/addresses' {
  export const LOOPBACK_IPV4: string;
  export const LOOPBACK_IPV6: string;
  export const LOOPBACK_NAME: string;
  export const LOOPBACK_IPV4_NET: string;
  export const LOOPBACK_IPV4_PREFIX: number;
  export const ANY_IPV4: string;
  export const ANY_IPV6: string;
  export const TAILSCALE_IPV4_NET: string;
  export const TAILSCALE_IPV4_PREFIX: number;
  export const TAILSCALE_IPV4_CIDR: string;
  export const TAILSCALE_IPV6_NET: string;
  export const TAILSCALE_IPV6_PREFIX: number;
  export const TAILSCALE_IPV6_CIDR: string;
  export const TAILSCALE_DNS_SUFFIX: string;
  export const CONTAINER_HOST_NAMES: readonly string[];
  export function isLoopbackIp(host: string): boolean;
  export function isTailscaleIp(host: string): boolean;
}
