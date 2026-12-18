// Idempotency (docs/phase-2b.md §4.4): an act or end call claims (eventId, toolUseId) with one insert before anything acts (unique, migration 0007).
// The claim is the action's record (updateClaim, settleClaim); a claim left `running` is never run again.
import type { Db } from 'mongodb';
import type { ToolResult } from '../errors.ts';
import { ACTIONS } from './model.ts';

/** A claim's key: the call it belongs to. */
export interface ClaimKey {
  eventId: string;
  toolUseId: string;
}

/** A replay's `drafted`: the first result was a draft (shadow mode), for its audit outcome. */
export type ClaimResult = { state: 'claimed' } | { state: 'replay'; result: ToolResult; drafted: boolean } | { state: 'running' } | { state: 'other-tool' };

/** Fields a claim's own bookkeeping uses; a handler may not set them. */
const RESERVED = new Set(['_id', 'eventId', 'toolUseId', 'tool', 'at', 'claim', 'result', 'shadow']);

const isResult = (v: unknown): v is ToolResult =>
  v !== null && typeof v === 'object' && typeof (v as ToolResult).is_error === 'boolean' && (v as ToolResult).content !== null && typeof (v as ToolResult).content === 'object';

/** Claims (eventId, toolUseId) for this tool, or says why not: its first result, still running, or another tool's. `stamp`: shadow mode's (handlers/shadow.ts). */
export async function claimCall(db: Db, input: ClaimKey & { tool: string; by: string; now: Date; stamp?: { shadow?: true } }): Promise<ClaimResult> {
  const actions = db.collection(ACTIONS);
  try {
    await actions.insertOne({ eventId: input.eventId, toolUseId: input.toolUseId, tool: input.tool, status: 'claimed', at: input.now, claim: { by: input.by, state: 'running' }, ...input.stamp });
    return { state: 'claimed' };
  } catch (err) {
    if ((err as { code?: unknown }).code !== 11000) throw err;
  }
  const first = await actions.findOne({ eventId: input.eventId, toolUseId: input.toolUseId }, { projection: { tool: 1, claim: 1, result: 1 } });
  // gone only if the TTL removed it: treat as running (never act twice)
  if (!first) return { state: 'running' };
  if (first.tool !== input.tool) return { state: 'other-tool' };
  const claim = first.claim as { state?: unknown; drafted?: unknown } | undefined;
  if (claim?.state === 'settled' && isResult(first.result)) return { state: 'replay', result: first.result, drafted: claim.drafted === true };
  return { state: 'running' };
}

/** Keeps the call's result on its claim, once, and `drafted` when it was a draft (shadow mode). True when it was stored now. */
export async function settleClaim(db: Db, claim: ClaimKey, result: ToolResult, now: Date, drafted = false): Promise<boolean> {
  const r = await db.collection(ACTIONS).updateOne({ eventId: claim.eventId, toolUseId: claim.toolUseId, 'claim.state': 'running' }, [
    {
      $set: {
        result: { $literal: result },
        'claim.state': 'settled',
        'claim.settledAt': now,
        ...(drafted ? { 'claim.drafted': true } : {}),
        status: { $cond: [{ $eq: ['$status', 'claimed'] }, 'done', '$status'] },
      },
    },
  ]);
  return r.modifiedCount === 1;
}

/** For handlers: sets fields on this call's claim while it runs; the claim's own fields are refused (thrown). */
export async function updateClaim(db: Db, claim: ClaimKey, fields: Record<string, unknown>): Promise<void> {
  for (const k of Object.keys(fields)) if (RESERVED.has(k.split('.')[0] as string)) throw new TypeError(`updateClaim: ${k} belongs to the claim`);
  await db.collection(ACTIONS).updateOne({ eventId: claim.eventId, toolUseId: claim.toolUseId, 'claim.state': 'running' }, { $set: fields });
}
