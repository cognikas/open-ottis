// Token operations over Better Auth's api-key plugin: the store verifyToken reads, create, list,
// revoke and the kill switch.
import type { Db } from 'mongodb';
import { BINDABLE_SESSION_KINDS, BINDABLE_SESSION_TRUST, KILL_SWITCH_KINDS, isActive } from 'ottis/auth/tokens';
import type { Auth } from './auth.ts';
import { audit, auditTokenUse } from './audit.ts';
import { raiseAlert } from './alerts.ts';
import { scopesToStatements } from './access.ts';
import { emit } from './events.ts';
import type { ApiScope, Role } from './access.ts';
import { withdrawTokenProposals } from './proposals.ts';
import { planToken, standingOf, tokenView, verifyToken } from './tokens.ts';
import type { CreateTokenInput, OwnerRecord, PlanContext, PlanRefusal, TokenCheck, TokenRecord, TokenStanding, TokenStore, TokenView } from './tokens.ts';

type Where = { field: string; value: unknown; operator?: string; connector?: 'AND' | 'OR' };
interface Adapter {
  findOne<T>(q: { model: string; where: Where[] }): Promise<T | null>;
  findMany<T>(q: { model: string; where?: Where[]; limit?: number; sortBy?: { field: string; direction: 'asc' | 'desc' } }): Promise<T[]>;
  updateMany(q: { model: string; where: Where[]; update: Record<string, unknown> }): Promise<number>;
  update<T>(q: { model: string; where: Where[]; update: Record<string, unknown> }): Promise<T | null>;
}

async function adapter(auth: Auth): Promise<Adapter> {
  return (await auth.$context).adapter as unknown as Adapter;
}

const asDate = (v: unknown): Date | null => (v instanceof Date ? v : typeof v === 'string' || typeof v === 'number' ? new Date(v) : null);

export function tokenStore(auth: Auth): TokenStore {
  return {
    async byHash(hash) {
      const a = await adapter(auth);
      const doc = await a.findOne<Record<string, unknown>>({ model: 'apikey', where: [{ field: 'key', value: hash }] });
      if (!doc) return null;
      const rec: TokenRecord = {
        id: String(doc.id),
        configId: String(doc.configId),
        referenceId: String(doc.referenceId),
        name: typeof doc.name === 'string' ? doc.name : null,
        enabled: doc.enabled === true,
        expiresAt: doc.expiresAt == null ? null : asDate(doc.expiresAt),
        permissions: doc.permissions,
        metadata: doc.metadata,
      };
      return rec;
    },
    async owner(userId) {
      const a = await adapter(auth);
      const u = await a.findOne<Record<string, unknown>>({ model: 'user', where: [{ field: 'id', value: userId }] });
      if (!u) return null;
      const rec: OwnerRecord = { id: String(u.id), role: u.role, banned: u.banned, banExpires: asDate(u.banExpires), twoFactorEnabled: u.twoFactorEnabled };
      return rec;
    },
    async consume(key, configId, scope) {
      const r = (await auth.api.verifyApiKey({ body: { key, configId, permissions: scopesToStatements([scope]) } })) as {
        valid: boolean;
        error?: { code?: string } | null;
      };
      return r.valid ? { valid: true } : { valid: false, code: String(r.error?.code ?? 'INVALID') };
    },
  };
}

/** Where a token stands now (a proposal made with it needs 'active' at approve and apply time). Not a use. */
export async function tokenStanding(auth: Auth, tokenId: string, now = Date.now()): Promise<TokenStanding> {
  const a = await adapter(auth);
  const doc = await a.findOne<Record<string, unknown>>({ model: 'apikey', where: [{ field: 'id', value: tokenId }] });
  if (!doc) return 'unknown';
  const record = {
    configId: String(doc.configId),
    referenceId: String(doc.referenceId),
    enabled: doc.enabled === true,
    expiresAt: doc.expiresAt == null ? null : asDate(doc.expiresAt),
    permissions: doc.permissions,
  };
  return standingOf(record, await tokenStore(auth).owner(String(doc.referenceId)), now);
}

/**
 * Every use of a token goes through here: verifyToken, then the use audited. 'revalidate' is
 * not a use.
 */
export async function checkTokenUse(auth: Auth, db: Db, raw: unknown, scope: ApiScope, mode: 'use' | 'revalidate' = 'use'): Promise<TokenCheck> {
  const result = await verifyToken(raw, scope, tokenStore(auth), { mode });
  if (result.ok && mode === 'use') await auditTokenUse(db, { id: result.token.id, userId: result.token.userId, kind: result.token.kind }, scope);
  return result;
}

export async function listTokens(auth: Auth, ownerId: string | null): Promise<TokenView[]> {
  const a = await adapter(auth);
  const docs = await a.findMany<Record<string, unknown>>({
    model: 'apikey',
    ...(ownerId ? { where: [{ field: 'referenceId', value: ownerId }] } : {}),
    sortBy: { field: 'createdAt', direction: 'desc' },
    limit: 500,
  });
  return docs.map((d) => tokenView(d));
}

type PolicyDoc = Record<string, unknown> & { _id: string };

/** Ids of the active loop tokens now, any owner (one at a time: docs/phase-2b.md, section 3). */
async function activeLoopTokens(auth: Auth, now = Date.now()): Promise<string[]> {
  const a = await adapter(auth);
  const docs = await a.findMany<Record<string, unknown>>({
    model: 'apikey',
    where: [
      { field: 'configId', value: 'loop' },
      { field: 'enabled', value: true, connector: 'AND' },
    ],
    limit: 100,
  });
  return docs.filter((d) => isActive({ configId: d.configId, enabled: d.enabled, expiresAt: d.expiresAt == null ? null : asDate(d.expiresAt) }, now)).map((d) => String(d.id));
}

/** The sessions a session token may be bound to now: kind claude-code or agent, trust internal-session. */
export async function bindableSessions(db: Db): Promise<{ id: string; name: string }[]> {
  const docs = await db
    .collection<PolicyDoc>('sessions')
    .find({ kind: { $in: [...BINDABLE_SESSION_KINDS] }, trust: BINDABLE_SESSION_TRUST }, { projection: { _id: 1, name: 1 } })
    .sort({ _id: 1 })
    .limit(200)
    .toArray();
  return docs.map((d) => ({ id: d._id, name: typeof d.name === 'string' ? d.name : '' }));
}

/** settings.ottis.sessionId as stored now: Ottis's own session. */
async function ottisSessionId(db: Db): Promise<unknown> {
  const s = await db.collection<PolicyDoc>('settings').findOne({ _id: 'settings:main' }, { projection: { ottis: 1 } });
  const ottis = s?.ottis;
  return ottis !== null && typeof ottis === 'object' ? (ottis as Record<string, unknown>).sessionId : undefined;
}

const sessionDoc = (db: Db, id: unknown) => (typeof id === 'string' ? db.collection<PolicyDoc>('sessions').findOne({ _id: id }) : Promise.resolve(null));

/**
 * Creates a token for the viewer; the raw key is returned once, never stored or logged. Loop
 * and session tokens: superadmin only, with the binding the tools check at every use; one
 * active loop token at a time.
 */
export async function createToken(
  auth: Auth,
  db: Db,
  viewer: { userId: string; role: Role },
  input: CreateTokenInput,
): Promise<{ ok: true; key: string; token: TokenView } | { ok: false; why: PlanRefusal }> {
  const active = (await listTokens(auth, viewer.userId)).filter((t) => t.status === 'active').map((t) => t.purpose);
  const ctx: PlanContext = { activePurposes: active };
  if ((input.kind === 'loop' || input.kind === 'session') && viewer.role === 'superadmin') {
    ctx.ottisSessionId = await ottisSessionId(db);
    ctx.session = await sessionDoc(db, input.kind === 'loop' ? ctx.ottisSessionId : input.sessionId);
    if (input.kind === 'loop') ctx.activeLoopTokens = (await activeLoopTokens(auth)).length;
  }
  const planned = planToken(viewer.role, input, ctx);
  if (!planned.ok) return planned;
  const { plan } = planned;
  const created = (await auth.api.createApiKey({
    body: {
      configId: plan.configId,
      name: plan.name,
      expiresIn: plan.expiresIn,
      userId: viewer.userId,
      permissions: plan.permissions,
      metadata: plan.metadata,
    },
  })) as Record<string, unknown> & { key: string; id: string };
  const view = tokenView({ ...created, referenceId: viewer.userId, enabled: true });
  const actor = { userId: viewer.userId, role: viewer.role };
  if (plan.configId === 'loop') {
    // Racing creations: each looks again once stored, and if another loop token is active its own
    // is disabled before its key is shown.
    const others = (await activeLoopTokens(auth)).filter((id) => id !== view.id);
    if (others.length > 0) {
      const a = await adapter(auth);
      await a.update({ model: 'apikey', where: [{ field: 'id', value: view.id }], update: { enabled: false, updatedAt: new Date() } });
      await audit(db, { type: 'token.create', outcome: 'denied', actor, target: { kind: 'token', id: view.id }, meta: { kind: plan.configId, why: 'loop-active' } });
      return { ok: false, why: 'loop-active' };
    }
  }
  const sessionId = view.sessionId ?? undefined;
  await audit(db, { type: 'token.create', outcome: 'ok', actor, target: { kind: 'token', id: view.id }, meta: { kind: plan.configId, scopes: view.scopes, days: input.expiresInDays, ...(sessionId ? { sessionId } : {}) } });
  await raiseAlert(db, 'token.created', { userId: viewer.userId, tokenId: view.id, kind: plan.configId, ...(sessionId ? { sessionId } : {}) });
  return { ok: true, key: created.key, token: view };
}

/** Withdraws the pending proposals of revoked tokens; never blocks the revocation. */
async function withdrawQuietly(db: Db, which: Parameters<typeof withdrawTokenProposals>[1], actor: { userId: string; role?: string }, why: string): Promise<void> {
  try {
    await withdrawTokenProposals(db, which, actor, why);
  } catch (e) {
    console.error(`tokens: pending proposals not withdrawn (${e instanceof Error ? e.name : 'unknown'}); approve and apply still refuse them`);
  }
}

/** Revokes one token: its owner, or a superadmin (tokens:revoke-any). Kept, disabled, for the list. */
export async function revokeToken(auth: Auth, db: Db, viewer: { userId: string; role: Role }, tokenId: string, any: boolean): Promise<boolean> {
  const a = await adapter(auth);
  const doc = await a.findOne<Record<string, unknown>>({ model: 'apikey', where: [{ field: 'id', value: tokenId }] });
  if (!doc || (!any && String(doc.referenceId) !== viewer.userId)) return false;
  if (doc.enabled !== true) return true;
  await a.update({ model: 'apikey', where: [{ field: 'id', value: tokenId }], update: { enabled: false, updatedAt: new Date() } });
  emit('token.revoked', { tokenId });
  await audit(db, { type: 'token.revoke', outcome: 'ok', actor: { userId: viewer.userId, role: viewer.role }, target: { kind: 'token', id: tokenId }, meta: { kind: String(doc.configId), owner: String(doc.referenceId) } });
  await raiseAlert(db, 'token.revoked', { userId: viewer.userId, tokenId, kind: String(doc.configId) });
  // Its pending proposals go with it (an approved one is refused at apply: the token is no longer active).
  await withdrawQuietly(db, { tokenId }, { userId: viewer.userId, role: viewer.role }, 'token-revoked');
  return true;
}

/**
 * Disables every enabled token a user owns (a two-factor reset); sockets re-checked at once.
 * Returns how many.
 */
export async function revokeUserTokens(auth: Auth, db: Db, actor: { userId: string; role?: string }, userId: string, why: string): Promise<number> {
  const a = await adapter(auth);
  const count = await a.updateMany({
    model: 'apikey',
    where: [
      { field: 'referenceId', value: userId },
      { field: 'enabled', value: true, connector: 'AND' },
    ],
    update: { enabled: false, updatedAt: new Date() },
  });
  emit('user.changed', { userId });
  await audit(db, { type: 'token.revoke', outcome: 'ok', actor, target: { kind: 'user', id: userId }, meta: { why, count } });
  await withdrawQuietly(db, { ownerId: userId }, actor, why);
  return count;
}

/**
 * The kill switch: disables every agent, loop and session token at once (personal tokens
 * untouched). Returns how many.
 */
export async function killSwitch(auth: Auth, db: Db, viewer: { userId: string; role: Role }): Promise<number> {
  const a = await adapter(auth);
  const count = await a.updateMany({
    model: 'apikey',
    where: [
      { field: 'configId', value: [...KILL_SWITCH_KINDS], operator: 'in' },
      { field: 'enabled', value: true, connector: 'AND' },
    ],
    update: { enabled: false, updatedAt: new Date() },
  });
  emit('token.killswitch', {});
  await audit(db, { type: 'token.killswitch', outcome: 'ok', actor: { userId: viewer.userId, role: viewer.role }, meta: { count, kinds: [...KILL_SWITCH_KINDS] } });
  await raiseAlert(db, 'token.killswitch', { userId: viewer.userId, count });
  // Only agent tokens' pending proposals are withdrawn: loop and session tokens never hold
  // rules:propose.
  await withdrawQuietly(db, { tokenKind: 'agent' }, { userId: viewer.userId, role: viewer.role }, 'kill-switch');
  return count;
}
