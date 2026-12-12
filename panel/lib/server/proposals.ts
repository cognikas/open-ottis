// Proposals (docs/phase-2.md §6 to §8): the service layer behind the pages, server actions and HTTP
// API. Checks are the core's (policy/proposals); the apply goes through the guarded policy writer
// on ottis_policy, opened only by the apply; everything else runs on ottis_panel (never remove).
// Statuses: pending -> approved -> applied | refused; or rejected, expired, withdrawn. Pending
// expires after 7 days, approved 24 hours after approval (checked on every read). At most one open
// proposal per document (unique partial index). Per proposer and local day: 40 attempts (refused
// included, each takes its slot before any check) and 20 accepted (unique slots).
import { randomBytes } from 'node:crypto';
import type { Db, MongoClient } from 'mongodb';
import { applyOps, checkProposal, checkReason, docDigest, FORBIDDEN_BY_COLLECTION, PENDING_DAYS, recheckApply, reviewForStorage } from 'ottis/policy/proposals';
import type { Change, Op, Review, StoredProposal } from 'ottis/policy/proposals';
import { PolicyWriteRefused, readApplied, readStored, writePolicy } from 'ottis/db/policy-write';
import type { Role } from './access.ts';
import { raiseAlert } from './alerts.ts';
import { audit } from './audit.ts';
import { COLLECTIONS, POLICY_COLLECTIONS } from './collections.ts';
import type { PolicyCollection } from './collections.ts';
import { maskDeep, maskId, resolveMaskedId, scrubText } from './mask.ts';
import type { TokenStanding } from './tokens.ts';
import { localDay } from '../ui/format.ts';
import { readTimeZone } from './time-zone.ts';

/** Accepted proposals a day, per proposer. */
export const DAILY_CAP = 20;
/** Create attempts a day, per proposer, refused ones included (refusals must not be a free oracle). */
export const DAILY_ATTEMPTS = 40;
/** An approved proposal not applied within this long expires; "apply again" is refused after it. */
export const APPROVED_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How long an apply holds its claim: longer than a policy write can run (retries up to 120 s,
 * 60 s an attempt).
 */
export const CLAIM_MS = 5 * 60 * 1000;

export const PROPOSAL_STATUSES = ['pending', 'approved', 'applied', 'refused', 'rejected', 'expired', 'withdrawn'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
const OPEN: ProposalStatus[] = ['pending', 'approved'];

/** Who proposes: a panel user, or a token (by its owner, with the token's id, kind and purpose). */
export type Proposer =
  | { kind: 'user'; userId: string; role: Role }
  | { kind: 'token'; userId: string; role: Role; tokenId: string; tokenKind: 'personal' | 'agent'; purpose: string };

export interface ProposalDoc {
  _id: string;
  at: Date;
  expiresAt: Date;
  by: { kind: 'token' | 'user'; id: string; role?: string; tokenId?: string; tokenKind?: 'personal' | 'agent'; purpose?: string };
  quota?: string;
  op: Op;
  collection: PolicyCollection;
  docId: string;
  base: string | null;
  baseDigest: string | null;
  change: Change;
  /**
   * An update's stored values when made, of the fields it sets or unsets (migration 0006);
   * never leaves the server as is (masked on the detail page); absent on older proposals.
   */
  before?: Record<string, unknown>;
  reason: string;
  review: Review;
  status: ProposalStatus;
  decidedBy?: { userId: string; role?: string };
  decidedAt?: Date;
  appliedAt?: Date;
  applyClaim?: { at: Date; userId: string };
  applied?: { version: number | null; reconciled?: boolean };
  refusal?: { code: string; detail?: string };
}

export interface CreateInput {
  op: Op;
  collection: string;
  docId: string;
  change: Change;
  base?: string | null;
  reason: string;
}

/** Refusals at creation (the core's codes, plus these). */
export type CreateRefusal = string | 'open-exists' | 'limit';
export type CreateResult = { ok: true; proposal: ProposalDoc } | { ok: false; code: CreateRefusal; detail?: string };

type Doc = Record<string, unknown> & { _id: string };
type Who = { userId: string; role: Role };
const proposals = (db: Db) => db.collection<ProposalDoc>(COLLECTIONS.panel.proposals);
const attempts = (db: Db) => db.collection<{ _id: string; at: Date }>(COLLECTIONS.panel.proposalAttempts);
const isPolicyCollection = (c: string): c is PolicyCollection => (POLICY_COLLECTIONS as readonly string[]).includes(c);

// Days are local days in the settings' zone, the same helper as lib/ui/format.ts.
export { localDay };

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
/** "proposal:YYYYMMDD-<10 random characters>" (the local day). */
export function newProposalId(now: Date, tz: string): string {
  const bytes = randomBytes(10);
  let tail = '';
  for (const b of bytes) tail += ALPHABET[b % ALPHABET.length];
  return `proposal:${localDay(now, tz).replaceAll('-', '')}-${tail}`;
}

/**
 * The daily slot prefix of a proposer (local day): each token counts apart; a panel user counts
 * as itself.
 */
export function quotaPrefix(who: Proposer, now: Date, tz: string): string {
  const day = localDay(now, tz);
  return who.kind === 'token' ? `token:${who.tokenId}:${day}` : `user:${who.userId}:${day}`;
}
const slot = (prefix: string, n: number) => `${prefix}#${String(n).padStart(2, '0')}`;
// "#" sorts just before "$": every slot of the prefix is in [prefix#, prefix$).
const slotRange = (prefix: string) => ({ $gte: `${prefix}#`, $lt: `${prefix}$` });

function byOf(who: Proposer): ProposalDoc['by'] {
  if (who.kind === 'user') return { kind: 'user', id: who.userId, role: who.role };
  return { kind: 'token', id: who.userId, role: who.role, tokenId: who.tokenId, tokenKind: who.tokenKind, purpose: who.purpose.slice(0, 60) };
}
const actorOf = (by: ProposalDoc['by']) => ({ userId: by.id, ...(by.role ? { role: by.role } : {}), ...(by.tokenId ? { tokenId: by.tokenId } : {}) });
const deciderOf = (p: Pick<ProposalDoc, 'decidedBy' | 'by'>) => (p.decidedBy ? { userId: p.decidedBy.userId, ...(p.decidedBy.role ? { role: p.decidedBy.role } : {}) } : actorOf(p.by));

function duplicateOn(err: unknown): 'open' | 'quota' | 'id' | null {
  const e = err as { code?: number; keyPattern?: Record<string, unknown> };
  if (e?.code !== 11000) return null;
  const keys = Object.keys(e.keyPattern ?? {});
  if (keys.includes('docId')) return 'open';
  if (keys.includes('quota')) return 'quota';
  if (keys.includes('_id')) return 'id';
  return null;
}

/** Takes one of the proposer's daily attempt slots (insert on a unique _id); false when used up. */
async function claimAttempt(db: Db, who: Proposer, now: Date, tz: string): Promise<boolean> {
  const prefix = quotaPrefix(who, now, tz);
  let n = await attempts(db).countDocuments({ _id: slotRange(prefix) });
  for (let tries = 0; tries <= DAILY_ATTEMPTS + 5; tries += 1) {
    if (n >= DAILY_ATTEMPTS) return false;
    try {
      await attempts(db).insertOne({ _id: slot(prefix, n), at: now });
      return true;
    } catch (err) {
      if ((err as { code?: number })?.code !== 11000) throw err;
      n += 1;
    }
  }
  return false;
}

const claimFree = (now: Date) => ({ $or: [{ applyClaim: { $exists: false } }, { 'applyClaim.at': { $lt: new Date(now.getTime() - CLAIM_MS) } }] });

/**
 * Open proposals past their time (on read), unless their write committed or an apply holds
 * them; each expiry audited once. `filter` narrows it.
 */
export async function expireOpen(db: Db, now = new Date(), filter: Record<string, unknown> = {}): Promise<number> {
  const stale = await proposals(db)
    .find({ ...filter, status: { $in: OPEN }, expiresAt: { $lte: now } })
    .limit(200)
    .toArray();
  let n = 0;
  for (const p of stale) {
    let r;
    if (p.status === 'approved') {
      const record = await readApplied(db, p._id);
      if (record) {
        await reconcileApplied(db, p, now, record.version ?? null);
        continue;
      }
      r = await proposals(db).updateOne({ _id: p._id, status: 'approved', expiresAt: { $lte: now }, ...claimFree(now) }, { $set: { status: 'expired' }, $unset: { applyClaim: '' } });
    } else {
      r = await proposals(db).updateOne({ _id: p._id, status: 'pending', expiresAt: { $lte: now } }, { $set: { status: 'expired', decidedAt: now } });
    }
    if (r.modifiedCount !== 1) continue;
    n += 1;
    await audit(db, { type: 'proposal.expire', outcome: 'ok', actor: actorOf(p.by), target: { kind: 'proposal', id: p._id }, meta: { collection: p.collection, was: p.status } });
  }
  return n;
}

/** The real id behind the one the caller gave (callers only ever see masked ids); null when none. */
export function resolveDocId(given: string, stored: Record<string, Doc[]>, collection: PolicyCollection): string | null {
  return resolveMaskedId(given, (stored[collection] ?? []).map((d) => d._id));
}

/**
 * Creates a proposal. The order matters: attempt slot (refusals cost one), one open per
 * document, the core's checkProposal, then the accepted cap; stored pending with its review.
 * Audited and alerted; a refusal is audited by code only. Over the day's cap: refused without a
 * check or an audit.
 */
export async function createProposal(db: Db, who: Proposer, input: CreateInput, deps: { digestKey: Uint8Array; now?: Date; timeZone?: string }): Promise<CreateResult> {
  const now = deps.now ?? new Date();
  const tz = deps.timeZone ?? (await readTimeZone(db));
  if (!(await claimAttempt(db, who, now, tz))) return { ok: false, code: 'limit' };
  const r = await checkAndStore(db, who, input, deps.digestKey, now, tz);
  if (!r.ok) {
    await audit(db, {
      type: 'proposal.create',
      outcome: 'failed',
      actor: actorOf(byOf(who)),
      // "refusal", not "code": the audit drops any key named code (it could be a one-time code).
      meta: { via: who.kind, refusal: r.code, ...(isPolicyCollection(input.collection) ? { collection: input.collection } : {}) },
    });
  }
  return r;
}

async function checkAndStore(db: Db, who: Proposer, input: CreateInput, digestKey: Uint8Array, now: Date, tz: string): Promise<CreateResult> {
  if (checkReason(input.reason)) return { ok: false, code: 'bad-reason' };
  if (!isPolicyCollection(input.collection)) return { ok: false, code: 'unknown-collection' };
  const collection = input.collection;
  const stored = (await readStored(db, POLICY_COLLECTIONS)) as Record<string, Doc[]>;
  const docId = resolveDocId(input.docId, stored, collection);
  if (docId === null) return { ok: false, code: 'not-found' };
  // One open proposal per document (an expired one is expired first).
  await expireOpen(db, now, { collection, docId });
  if (await proposals(db).findOne({ collection, docId, status: { $in: OPEN } }, { projection: { _id: 1 } })) return { ok: false, code: 'open-exists' };
  const checked = await checkProposal(
    { op: input.op, collection, docId, change: input.change, ...(input.base !== undefined ? { base: input.base } : {}) },
    stored,
    { now: now.toISOString(), digestKey },
  );
  if (!checked.ok) {
    const added = checked.review?.checks.problems.added.map((p) => p.kind) ?? [];
    const detail = checked.detail ?? (added.length ? [...new Set(added)].join(', ') : undefined);
    return { ok: false, code: checked.code, ...(detail ? { detail: scrubText(detail).slice(0, 300) } : {}) };
  }
  const prefix = quotaPrefix(who, now, tz);
  let n = await proposals(db).countDocuments({ quota: slotRange(prefix) });
  const doc: ProposalDoc = {
    _id: '',
    at: now,
    expiresAt: new Date(now.getTime() + PENDING_DAYS * DAY_MS),
    by: byOf(who),
    op: input.op,
    collection,
    docId,
    base: checked.base,
    baseDigest: checked.baseDigest,
    change: input.change,
    ...(input.op === 'update' ? { before: beforeOf(collection, stored[collection]?.find((d) => d._id === docId) ?? null, input.change) } : {}),
    reason: input.reason,
    review: reviewForStorage(checked.review),
    status: 'pending',
  };
  for (let tries = 0; ; tries += 1) {
    if (n >= DAILY_CAP || tries > DAILY_CAP + 5) return { ok: false, code: 'limit' };
    doc._id = newProposalId(now, tz);
    doc.quota = slot(prefix, n);
    try {
      await proposals(db).insertOne(doc);
      break;
    } catch (err) {
      const on = duplicateOn(err);
      if (on === 'open') return { ok: false, code: 'open-exists' };
      if (on === 'quota') n += 1;
      else if (on !== 'id') throw err;
    }
  }
  const widening = doc.review.widening;
  await audit(db, {
    type: 'proposal.create',
    outcome: 'ok',
    actor: actorOf(doc.by),
    target: { kind: 'proposal', id: doc._id },
    meta: { via: who.kind, op: doc.op, collection, docId: maskId(docId), widening, prompt: doc.review.prompt },
  });
  await raiseAlert(db, 'proposal.created', {
    proposalId: doc._id,
    collection,
    userId: doc.by.id,
    ...(doc.by.tokenId ? { tokenId: doc.by.tokenId } : {}),
    widening: widening.length,
  });
  return { ok: true, proposal: doc };
}

/** One proposal (expired first, when its time is over), or null. */
export async function getProposal(db: Db, id: string, now = new Date()): Promise<ProposalDoc | null> {
  await expireOpen(db, now, { _id: id });
  return proposals(db).findOne({ _id: id });
}

export interface ListQuery {
  /** Only the proposals this token made (the API: "own"). */
  tokenId?: string;
  /** Only the proposals of this user (any channel). */
  userId?: string;
  status?: ProposalStatus;
  limit?: number;
  offset?: number;
}

/** Proposals, newest first; at most 100 a page. */
export async function listProposals(db: Db, q: ListQuery = {}, now = new Date()): Promise<{ items: ProposalDoc[]; total: number }> {
  await expireOpen(db, now);
  const filter: Record<string, unknown> = {};
  if (q.tokenId) filter['by.tokenId'] = q.tokenId;
  if (q.userId) filter['by.id'] = q.userId;
  if (q.status) filter.status = q.status;
  const limit = Math.max(1, Math.min(q.limit ?? 50, 100));
  const offset = Math.max(0, Math.min(q.offset ?? 0, 10_000));
  const [items, total] = await Promise.all([
    proposals(db).find(filter).sort({ at: -1, _id: -1 }).skip(offset).limit(limit).toArray(),
    proposals(db).countDocuments(filter),
  ]);
  return { items, total };
}

export type DecideResult = { ok: true } | { ok: false; error: 'conflict' };

/** The proposer (the same panel user, whatever channel they used) withdraws a pending proposal. */
export async function withdrawProposal(db: Db, who: Who, id: string, now = new Date()): Promise<DecideResult> {
  await expireOpen(db, now, { _id: id });
  const r = await proposals(db).findOneAndUpdate(
    { _id: id, status: 'pending', 'by.id': who.userId },
    { $set: { status: 'withdrawn', decidedBy: { userId: who.userId, role: who.role }, decidedAt: now } },
  );
  if (!r) return { ok: false, error: 'conflict' };
  await audit(db, { type: 'proposal.withdraw', outcome: 'ok', actor: { userId: who.userId, role: who.role }, target: { kind: 'proposal', id } });
  return { ok: true };
}

/**
 * A token was revoked (or its owner's, or the kill switch): its pending proposals are
 * withdrawn; approved ones are refused at apply. One audit with the count.
 */
export async function withdrawTokenProposals(
  db: Db,
  which: { tokenId: string } | { ownerId: string } | { tokenKind: 'agent' },
  actor: { userId: string; role?: string },
  why: string,
  now = new Date(),
): Promise<number> {
  const filter: Record<string, unknown> = { 'by.kind': 'token', status: 'pending' };
  if ('tokenId' in which) filter['by.tokenId'] = which.tokenId;
  else if ('ownerId' in which) filter['by.id'] = which.ownerId;
  else filter['by.tokenKind'] = which.tokenKind;
  const decidedBy = { userId: actor.userId, ...(actor.role ? { role: actor.role } : {}) };
  const r = await proposals(db).updateMany(filter, { $set: { status: 'withdrawn', decidedBy, decidedAt: now } });
  if (r.modifiedCount > 0) {
    await audit(db, { type: 'proposal.withdraw', outcome: 'ok', actor, meta: { why, count: r.modifiedCount, ...('tokenId' in which ? { tokenId: which.tokenId } : {}) } });
  }
  return r.modifiedCount;
}

/**
 * A superadmin rejects a pending proposal, or an approved one not being applied whose write did
 * not commit. No code needed.
 */
export async function rejectProposal(db: Db, who: Who, id: string, now = new Date()): Promise<DecideResult> {
  await expireOpen(db, now, { _id: id });
  const record = await readApplied(db, id);
  if (record) {
    const p = await proposals(db).findOne({ _id: id, status: 'approved' });
    if (p) await reconcileApplied(db, p, now, record.version ?? null);
    return { ok: false, error: 'conflict' };
  }
  const r = await proposals(db).findOneAndUpdate(
    { _id: id, $or: [{ status: 'pending', expiresAt: { $gt: now } }, { status: 'approved', ...claimFree(now) }] },
    { $set: { status: 'rejected', decidedBy: { userId: who.userId, role: who.role }, decidedAt: now }, $unset: { applyClaim: '' } },
  );
  if (!r) return { ok: false, error: 'conflict' };
  await audit(db, { type: 'proposal.reject', outcome: 'ok', actor: { userId: who.userId, role: who.role }, target: { kind: 'proposal', id }, meta: { was: r.status } });
  return { ok: true };
}

/** What the apply needs: the digest key, the database name, the policy writer's connection, and the tokens' standing. */
export interface ApplyDeps {
  digestKey: Uint8Array;
  dbName: string;
  /** Opens a connection as ottis_policy, runs fn, closes it. Throws PolicyWriterUnavailable when it cannot (no password, no database). */
  policyWriter: <T>(fn: (client: MongoClient) => Promise<T>) => Promise<T>;
  /** Where a token stands now (token-service.ts tokenStanding). */
  tokenStanding: (tokenId: string) => Promise<TokenStanding>;
  now?: Date;
}

export type ApplyResult =
  | { ok: true; status: 'applied'; version: number | null; widening: string[]; reconciled?: boolean }
  | { ok: true; status: 'refused'; code: string }
  /** The write's outcome is unknown (the connection broke during the commit): "apply again" reconciles it. */
  | { ok: true; status: 'unknown' }
  /** The approval is over 24 hours old: the proposal expired; nothing was written. */
  | { ok: true; status: 'expired' }
  | { ok: false; error: 'conflict' | 'unavailable' };

/** A token's proposal needs its token still active and its owner not banned; a panel user's always stands. */
async function proposerStands(p: ProposalDoc, deps: ApplyDeps): Promise<boolean> {
  if (p.by.kind !== 'token') return true;
  if (!p.by.tokenId) return false;
  return (await deps.tokenStanding(p.by.tokenId)) === 'active';
}

/**
 * A superadmin approves a pending proposal (the caller verified the TOTP code) and the apply
 * runs at once; self-approval is allowed and audited as selfApproved.
 */
export async function approveProposal(db: Db, who: Who, id: string, deps: ApplyDeps): Promise<ApplyResult> {
  const now = deps.now ?? new Date();
  await expireOpen(db, now, { _id: id });
  const p = await proposals(db).findOne({ _id: id, status: 'pending', expiresAt: { $gt: now } });
  if (!p) return { ok: false, error: 'conflict' };
  if (!(await proposerStands(p, deps))) return refuse(db, who, p, 'proposer-revoked', 'pending', now);
  const r = await proposals(db).findOneAndUpdate(
    { _id: id, status: 'pending', expiresAt: { $gt: now } },
    { $set: { status: 'approved', decidedBy: { userId: who.userId, role: who.role }, decidedAt: now, expiresAt: new Date(now.getTime() + APPROVED_MS) } },
  );
  if (!r) return { ok: false, error: 'conflict' };
  await audit(db, {
    type: 'proposal.approve',
    outcome: 'ok',
    actor: { userId: who.userId, role: who.role },
    target: { kind: 'proposal', id },
    meta: { collection: r.collection, widening: r.review.widening, prompt: r.review.prompt, selfApproved: who.userId === r.by.id },
  });
  return applyProposal(db, who, id, deps);
}

/**
 * Records as applied an approved proposal whose write committed (in policy_applied) but whose
 * status was not updated; audited and alerted as the apply.
 */
async function reconcileApplied(db: Db, p: ProposalDoc, now: Date, version: number | null): Promise<void> {
  const r = await proposals(db).updateOne(
    { _id: p._id, status: 'approved' },
    { $set: { status: 'applied', appliedAt: now, applied: { version, reconciled: true } }, $unset: { applyClaim: '' } },
  );
  if (r.modifiedCount !== 1) return;
  const widening = p.review.widening;
  const actor = deciderOf(p);
  await audit(db, {
    type: 'proposal.apply',
    outcome: 'ok',
    actor,
    target: { kind: 'proposal', id: p._id },
    meta: { reconciled: true, collection: p.collection, docId: maskId(p.docId), version, widening },
  });
  if (widening.length) await raiseAlert(db, 'proposal.widening-applied', { proposalId: p._id, collection: p.collection, userId: actor.userId, widening: widening.length });
}

const writerUnavailable = (err: unknown) => err instanceof Error && err.name === 'PolicyWriterUnavailable';

/**
 * Applies an approved proposal through the guarded policy writer: one snapshot transaction
 * re-checks everything (recheckApply), writes only the approved change, bumps the version and
 * records it in policy_applied; exactly once.
 * - refused: nothing written; the proposal is refused with the code; audited and alerted.
 * - writer unavailable or outcome unknown: it stays approved; "apply again" reconciles.
 * - over 24 hours after approval: it expires.
 */
export async function applyProposal(db: Db, who: Who, id: string, deps: ApplyDeps): Promise<ApplyResult> {
  const now = deps.now ?? new Date();
  const p = await proposals(db).findOne({ _id: id, status: 'approved' });
  if (!p) return { ok: false, error: 'conflict' };
  const record = await readApplied(db, id);
  if (record) {
    await reconcileApplied(db, p, now, record.version ?? null);
    return { ok: true, status: 'applied', version: record.version ?? null, widening: p.review.widening, reconciled: true };
  }
  if (p.expiresAt.getTime() <= now.getTime()) {
    await expireOpen(db, now, { _id: id });
    return { ok: true, status: 'expired' };
  }
  if (!(await proposerStands(p, deps))) return refuse(db, who, p, 'proposer-revoked', 'approved', now);
  const claimed = await proposals(db).findOneAndUpdate(
    { _id: id, status: 'approved', expiresAt: { $gt: now }, ...claimFree(now) },
    { $set: { applyClaim: { at: now, userId: who.userId } } },
    { returnDocument: 'after' },
  );
  if (!claimed) return { ok: false, error: 'conflict' };
  const nowIso = now.toISOString();
  const opts = { now: nowIso, digestKey: deps.digestKey };
  const proposal: StoredProposal = {
    _id: claimed._id,
    op: claimed.op,
    collection: claimed.collection,
    docId: claimed.docId,
    change: claimed.change,
    base: claimed.base,
    baseDigest: claimed.baseDigest,
  };
  let widening: string[] = [];
  let version: number;
  try {
    ({ version } = await deps.policyWriter(async (client) => {
      const current = (await client.db(deps.dbName).collection<Doc>(proposal.collection).findOne({ _id: proposal.docId })) ?? null;
      // An update whose document is gone has no writes: the recheck refuses it (not-found).
      const expected = proposal.op === 'update' && !current ? {} : applyOps(proposal, current, nowIso);
      return writePolicy(client, deps.dbName, {
        collections: POLICY_COLLECTIONS,
        expected,
        recheck: async (stored, _version, ctx) => {
          const r = await recheckApply(proposal, stored, ctx, opts);
          widening = r.widening ?? [];
          return r;
        },
        by: { kind: 'proposal', id },
        now: nowIso,
      });
    }));
  } catch (err) {
    if (err instanceof PolicyWriteRefused) {
      if (err.code === 'already-applied') {
        const committed = await readApplied(db, id);
        await reconcileApplied(db, claimed, now, committed?.version ?? null);
        return { ok: true, status: 'applied', version: committed?.version ?? null, widening: claimed.review.widening, reconciled: true };
      }
      const code = err.code === 'blocked' ? (String(err.detail ?? 'blocked').split(',', 1)[0] ?? 'blocked').trim() : err.code;
      return refuse(db, who, claimed, code, 'approved', now);
    }
    // The claim is released so "apply again" can run and reconcile from the applied record.
    await proposals(db).updateOne({ _id: id, status: 'approved' }, { $unset: { applyClaim: '' } }).catch(() => undefined);
    if (writerUnavailable(err)) {
      console.error('proposals: apply did not run (policy writer unavailable)');
      return { ok: false, error: 'unavailable' };
    }
    console.error(`proposals: apply outcome unknown (${err instanceof Error ? err.name : 'unknown'}); apply again reconciles it`);
    return { ok: true, status: 'unknown' };
  }
  await proposals(db).updateOne(
    { _id: id, status: 'approved' },
    { $set: { status: 'applied', appliedAt: now, applied: { version } }, $unset: { applyClaim: '' } },
  );
  await audit(db, {
    type: 'proposal.apply',
    outcome: 'ok',
    actor: { userId: who.userId, role: who.role },
    target: { kind: 'proposal', id },
    meta: { collection: claimed.collection, docId: maskId(claimed.docId), version, widening, selfApproved: who.userId === claimed.by.id },
  });
  if (widening.length) await raiseAlert(db, 'proposal.widening-applied', { proposalId: id, collection: claimed.collection, userId: who.userId, widening: widening.length });
  return { ok: true, status: 'applied', version, widening };
}

async function refuse(db: Db, who: Who, p: ProposalDoc, code: string, from: 'pending' | 'approved', now: Date): Promise<ApplyResult> {
  const safe = /^[a-z-]{1,40}$/.test(code) ? code : 'refused';
  const decided = from === 'pending' ? { decidedBy: { userId: who.userId, role: who.role }, decidedAt: now } : {};
  const r = await proposals(db).updateOne({ _id: p._id, status: from }, { $set: { status: 'refused', refusal: { code: safe }, ...decided }, $unset: { applyClaim: '' } });
  if (r.modifiedCount !== 1) return { ok: false, error: 'conflict' };
  await audit(db, { type: 'proposal.refuse', outcome: 'failed', actor: { userId: who.userId, role: who.role }, target: { kind: 'proposal', id: p._id }, meta: { refusal: safe, collection: p.collection } });
  await raiseAlert(db, 'proposal.refused', { proposalId: p._id, collection: p.collection, code: safe, userId: who.userId });
  return { ok: true, status: 'refused', code: safe };
}

// ---- review on open, and views -------------------------------------------------------------------

export interface LiveReview {
  /** The document is no longer the one the proposal was made against (or now exists, for a create). */
  changedSince: boolean;
  /** The checks on today's policy: ok, or the code they would refuse with now. */
  check: { ok: true } | { ok: false; code: string; detail?: string };
  review: Review | null;
}

/** The review again, on the policy as it is now (the detail page computes it on every open). */
export async function liveReview(db: Db, p: ProposalDoc, deps: { digestKey: Uint8Array; now?: Date }): Promise<{ live: LiveReview; stored: Record<string, Doc[]> }> {
  const now = deps.now ?? new Date();
  const stored = (await readStored(db, POLICY_COLLECTIONS)) as Record<string, Doc[]>;
  const current = (stored[p.collection] ?? []).find((d) => d._id === p.docId) ?? null;
  const changedSince =
    p.op === 'update' ? !current || (current.updatedAt ?? null) !== p.base || docDigest(p.collection, current, deps.digestKey) !== p.baseDigest : current !== null;
  const r = await checkProposal({ op: p.op, collection: p.collection, docId: p.docId, change: p.change }, stored, { now: now.toISOString(), digestKey: deps.digestKey });
  const live: LiveReview = r.ok
    ? { changedSince, check: { ok: true }, review: r.review }
    : { changedSince, check: { ok: false, code: r.code, ...(r.detail ? { detail: r.detail } : {}) }, review: r.review ?? null };
  return { live, stored };
}

/** Documents whose details only a superadmin sees: excluded persons and their chats. */
export function hiddenDocs(stored: Record<string, Doc[]>): Set<string> {
  const excluded = new Set((stored.persons ?? []).filter((p) => p.excluded === true).map((p) => p._id));
  const chats = (stored.chats ?? []).filter((c) => typeof c.personId === 'string' && excluded.has(c.personId));
  return new Set([...excluded, ...chats.map((c) => c._id)]);
}

const HIDDEN = '(hidden: excluded person)';
const hideValue = (v: unknown) => (typeof v === 'boolean' ? v : HIDDEN);

/** A change with every value but booleans hidden. */
export function hideChange(change: Change): Change {
  if ('doc' in change) return { doc: Object.fromEntries(Object.entries(change.doc).map(([k, v]) => [k, k === '_id' ? v : hideValue(v)])) };
  return { ...(change.set ? { set: Object.fromEntries(Object.entries(change.set).map(([k, v]) => [k, hideValue(v)])) } : {}), ...(change.unset ? { unset: change.unset } : {}) };
}

/** Text shown in place of a value that is never shown (a relay's content). */
export const NOT_SHOWN = '(not shown)';
/** Fields whose values a proposal page never shows: a relay's text, summary and content reference. */
export const neverShown = (collection: string, field: string): boolean => (FORBIDDEN_BY_COLLECTION[collection] ?? []).includes(field);

/**
 * The stored values an update replaces (fields it sets or unsets that exist); never-shown
 * fields are never recorded.
 */
export function beforeOf(collection: string, current: Record<string, unknown> | null, change: Change): Record<string, unknown> {
  if ('doc' in change) return {};
  const fields = [...Object.keys(change.set ?? {}), ...(change.unset ?? [])];
  const out: Record<string, unknown> = {};
  for (const f of fields) {
    if (neverShown(collection, f) || !current || !Object.hasOwn(current, f) || current[f] === undefined) continue;
    out[f] = structuredClone(current[f]);
  }
  return out;
}

/** A change with the values of never-shown fields replaced (the core refuses them in a change; this is the display's own guard). */
export function withoutContent(collection: string, change: Change): Change {
  const strip = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, neverShown(collection, k) ? NOT_SHOWN : v]));
  if ('doc' in change) return { doc: strip(change.doc) };
  return { ...(change.set ? { set: strip(change.set) } : {}), ...(change.unset ? { unset: change.unset } : {}) };
}

export interface ProposalView {
  id: string;
  at: string;
  expiresAt: string;
  by: { kind: 'token' | 'user'; userId: string; role: string | null; tokenId: string | null; tokenKind: string | null; purpose: string | null };
  op: Op;
  collection: string;
  docId: string;
  base: string | null;
  change: Change;
  reason: string;
  review: Review;
  status: ProposalStatus;
  decidedBy: { userId: string; role: string | null } | null;
  decidedAt: string | null;
  appliedAt: string | null;
  refusal: { code: string } | null;
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);

/**
 * A proposal as it leaves the server: numbers and ids masked, the reason scrubbed. `hide`:
 * values hidden (an excluded person's document, non-superadmin viewer).
 */
export function proposalView(p: ProposalDoc, opts: { hide?: boolean; now?: Date } = {}): ProposalView {
  const now = opts.now ?? new Date();
  const status: ProposalStatus = p.status === 'pending' && p.expiresAt.getTime() <= now.getTime() ? 'expired' : p.status;
  return maskDeep({
    id: p._id,
    at: iso(p.at) ?? '',
    expiresAt: iso(p.expiresAt) ?? '',
    by: {
      kind: p.by.kind,
      userId: p.by.id,
      role: p.by.role ?? null,
      tokenId: p.by.tokenId ?? null,
      tokenKind: p.by.tokenKind ?? null,
      purpose: p.by.purpose ?? null,
    },
    op: p.op,
    collection: p.collection,
    docId: maskId(p.docId),
    base: p.base,
    change: withoutContent(p.collection, opts.hide ? hideChange(p.change) : p.change),
    reason: p.reason,
    review: p.review,
    status,
    decidedBy: p.decidedBy ? { userId: p.decidedBy.userId, role: p.decidedBy.role ?? null } : null,
    decidedAt: iso(p.decidedAt),
    appliedAt: iso(p.appliedAt),
    refusal: p.refusal ? { code: p.refusal.code } : null,
  });
}
