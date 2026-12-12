// The agent-facing operations (docs/phase-2.md §4, §5) as plain functions; api-v1.ts is one face
// over them.
// Inputs arrive validated; outputs are masked, excluded persons shown by id only, relays without
// text.
import type { Db } from 'mongodb';
import type { Role } from './access.ts';
import type { ApiTokenKind } from './auth-options.ts';
import { askEngine, EngineInputError } from './engine.ts';
import type { EngineAnswer } from './engine.ts';
import { maskDeep, resolveMaskedId } from './mask.ts';
import { loadSnapshot, PolicyUnavailable } from './policy.ts';
import { createProposal, getProposal, listProposals, proposalView } from './proposals.ts';
import type { ProposalStatus, ProposalView } from './proposals.ts';
import type { EngineAskInput, PolicyCollectionName, ProposalCreateInput } from './validate.ts';

export type ApiError = 'bad-request' | 'not-found' | 'refused' | 'conflict' | 'limit' | 'unavailable';
export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError; code?: string; detail?: string };

/** The verified token a call comes with (token.ts verifyToken). */
export interface TokenCaller {
  tokenId: string;
  userId: string;
  role: Role;
  /** Only personal and agent tokens reach this API. */
  kind: ApiTokenKind;
  purpose: string;
}

type Doc = Record<string, unknown> & { _id: string };
const RELAY_CONTENT = new Set(['text', 'summary', 'contentRef']);

async function excludedPersons(db: Db): Promise<Set<string>> {
  const docs = await db.collection<Doc>('persons').find({ excluded: true }, { projection: { _id: 1 } }).toArray();
  return new Set(docs.map((d) => d._id));
}

/** A policy document as a token sees it. */
export function apiDoc(collection: PolicyCollectionName, doc: Doc, excluded: ReadonlySet<string>): Record<string, unknown> {
  let out: Record<string, unknown> = { ...doc };
  if (collection === 'persons' && doc.excluded === true) out = { _id: doc._id, excluded: true };
  if (collection === 'chats' && typeof doc.personId === 'string' && excluded.has(doc.personId)) {
    out.name = '(excluded person)';
    delete out.guidance;
  }
  if (collection === 'relays') out = Object.fromEntries(Object.entries(out).filter(([k]) => !RELAY_CONTENT.has(k)));
  return maskDeep(out);
}

export interface PolicyPage {
  collection: PolicyCollectionName;
  total: number;
  limit: number;
  offset: number;
  items: Record<string, unknown>[];
}

/** policy_list: one collection, masked, by _id, paged (at most 100). */
export async function policyList(db: Db, collection: PolicyCollectionName, page: { limit?: number; offset?: number } = {}): Promise<ApiResult<PolicyPage>> {
  const limit = Math.max(1, Math.min(page.limit ?? 50, 100));
  const offset = Math.max(0, Math.min(page.offset ?? 0, 10_000));
  const coll = db.collection<Doc>(collection);
  const [docs, total, excluded] = await Promise.all([coll.find({}).sort({ _id: 1 }).skip(offset).limit(limit).toArray(), coll.countDocuments({}), excludedPersons(db)]);
  return { ok: true, data: { collection, total, limit, offset, items: docs.map((d) => apiDoc(collection, d, excluded)) } };
}

/** policy_get: one document (by its id as shown, masked or not), masked, with its updatedAt. */
export async function policyGet(db: Db, collection: PolicyCollectionName, id: string): Promise<ApiResult<{ collection: PolicyCollectionName; item: Record<string, unknown> }>> {
  const coll = db.collection<Doc>(collection);
  const ids = id.includes('•') ? await coll.find({}, { projection: { _id: 1 } }).map((d) => d._id).toArray() : [id];
  const real = resolveMaskedId(id, ids);
  const doc = real === null ? null : await coll.findOne({ _id: real });
  if (!doc) return { ok: false, error: 'not-found' };
  return { ok: true, data: { collection, item: apiDoc(collection, doc, await excludedPersons(db)) } };
}

/** engine_ask: as the panel's "Ask the engine" (never writes). */
export async function engineAsk(db: Db, input: EngineAskInput): Promise<ApiResult<EngineAnswer>> {
  try {
    const snap = await loadSnapshot(db);
    return { ok: true, data: askEngine(input, snap) };
  } catch (err) {
    if (err instanceof EngineInputError) return { ok: false, error: 'refused', code: 'engine-input', detail: err.message };
    if (err instanceof PolicyUnavailable) return { ok: false, error: 'unavailable' };
    throw err;
  }
}

/** proposal_create: a proposal by this token (checked, capped, audited, alerted). */
export async function proposalCreate(db: Db, caller: TokenCaller, input: ProposalCreateInput, deps: { digestKey: Uint8Array; now?: Date }): Promise<ApiResult<ProposalView>> {
  const r = await createProposal(db, { kind: 'token', userId: caller.userId, role: caller.role, tokenId: caller.tokenId, tokenKind: caller.kind, purpose: caller.purpose }, input, deps);
  if (r.ok) return { ok: true, data: proposalView(r.proposal) };
  if (r.code === 'limit') return { ok: false, error: 'limit' };
  if (r.code === 'open-exists') return { ok: false, error: 'conflict', code: 'open-exists' };
  if (r.code === 'not-found') return { ok: false, error: 'not-found' };
  return { ok: false, error: 'refused', code: r.code, ...(r.detail ? { detail: r.detail } : {}) };
}

/** proposal_list: this token's own proposals, newest first, with their status. */
export async function proposalList(
  db: Db,
  caller: TokenCaller,
  q: { limit?: number; offset?: number; status?: ProposalStatus } = {},
): Promise<ApiResult<{ total: number; limit: number; offset: number; items: ProposalView[] }>> {
  const limit = Math.max(1, Math.min(q.limit ?? 50, 100));
  const offset = Math.max(0, Math.min(q.offset ?? 0, 10_000));
  const r = await listProposals(db, { tokenId: caller.tokenId, limit, offset, ...(q.status ? { status: q.status } : {}) });
  return { ok: true, data: { total: r.total, limit, offset, items: r.items.map((p) => proposalView(p)) } };
}

/** proposal_get: one of this token's own proposals (another's answers not-found). */
export async function proposalGet(db: Db, caller: TokenCaller, id: string): Promise<ApiResult<ProposalView>> {
  const p = await getProposal(db, id);
  if (!p || p.by.tokenId !== caller.tokenId) return { ok: false, error: 'not-found' };
  return { ok: true, data: proposalView(p) };
}
