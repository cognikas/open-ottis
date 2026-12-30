// The event step of POST /tools/v1/call (docs/phase-2b.md §4.4, §5.2 step 2): a known, recent event under the caller's live lease,
// its intake seal checked (seal.ts), the actor recomputed on the live policy, caps as conditional $incs,
// and act or end calls claimed before anything acts (claims.ts).
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { AuditWriter } from '../audit.ts';
import type { EventCheck, EventCheckInput, EventHooks } from '../call.ts';
import { toolError } from '../errors.ts';
import type { ToolResult } from '../errors.ts';
import { shadowBarred, shadowStamp } from '../handlers/shadow.ts';
import type { OpenWaMode } from '../openwa/types.ts';
import type { PolicyHolder } from '../policy.ts';
import { auditActor, standingActor } from './actor.ts';
import { claimCall, settleClaim } from './claims.ts';
import type { ClaimKey } from './claims.ts';
import { CAPS, cutoff, EVENTS, LEASE_MS, NO_EVENT_STREAK, TEST_DB } from './model.ts';
import type { Counters, Directory, EventDoc, KnownDoc, KnownEvent } from './model.ts';
import { hasIntakeSeal, KNOWN_FIELDS, KNOWN_PROJECTION } from './seal.ts';
import type { SealKey } from './seal.ts';

export type { KnownEvent } from './model.ts';

export interface EventHooksDeps {
  db: () => Db;
  policy: PolicyHolder;
  raise: RaiseAlert;
  audit: AuditWriter;
  sealKey: SealKey;
  /** OTTIS_OPENWA_MODE: in shadow each claim is stamped (handlers/shadow.ts); outside shadow nothing acts under an event the tools inserted in shadow. */
  mode: OpenWaMode;
}

const CAP_FIELD = { read: 'reads', act: 'actions' } as const;
const CAP_MESSAGE = {
  reads: 'This event has used all its reads; nothing was read.',
  actions: 'This event has used all its actions; nothing was done.',
} as const;
export const STOP_MESSAGE = 'The input was invalid again: stop. This event has failed, and nothing more runs under it.';
const NO_POLICY_MESSAGE = 'The policy has not been loaded yet, so no call can run; nothing was done.';
export const SHADOW_EVENT_MESSAGE = 'This event came from shadow mode; nothing was done.';

/** Raises the count of one counter if it is under its cap. True when it was raised. */
async function underCap(db: Db, id: string, field: keyof Counters, cap: number): Promise<boolean> {
  const r = await db.collection<EventDoc>(EVENTS).updateOne({ _id: id, [`counters.${field}`]: { $not: { $gte: cap } } }, { $inc: { [`counters.${field}`]: 1 } });
  return r.modifiedCount === 1;
}

/** Fails an event whose intake seal does not hold, and audits it. Shared with routes.ts. */
export async function refuseUnsealed(db: Db, audit: AuditWriter, id: string, at: Date, where: 'take' | 'lease' | 'model-call' | 'done' | 'call'): Promise<void> {
  const r = await db
    .collection<EventDoc>(EVENTS)
    .updateOne({ _id: id, status: { $in: ['queued', 'taken'] } }, { $set: { status: 'failed', outcome: { kind: 'failed', code: 'refused-insert' }, lease: null, doneAt: at } });
  if (r.modifiedCount !== 1) return;
  console.error(`ottis-tools: event ${id} has no valid intake seal; refused (${where})`);
  await audit({ at, type: 'event.refused', eventId: id, code: 'refused-insert', where });
}

export function createEventHooks(deps: EventHooksDeps): EventHooks {
  /** Calls in a row without a known event, per token (in memory: a restart starts again). */
  const streaks = new Map<string, number>();

  async function noEvent(input: EventCheckInput): Promise<EventCheck> {
    const n = (streaks.get(input.caller.id) ?? 0) + 1;
    streaks.set(input.caller.id, n);
    if (n === NO_EVENT_STREAK) await deps.raise('tools.no-event', { tokenId: input.caller.id, count: n });
    return { ok: false, code: 'no-event' };
  }

  async function check(input: EventCheckInput): Promise<EventCheck> {
    if (input.caller.kind !== 'loop') return noEvent(input);
    // No policy was ever loaded: there is no actor to act as, so nothing is looked up or renewed.
    const snapshot = deps.policy.state().snapshot;
    if (!snapshot) return { ok: false, code: 'unavailable', message: NO_POLICY_MESSAGE };
    const key = deps.sealKey(); // throws: the step is `unavailable`
    const db = deps.db();
    const at = input.now;
    const doc = await db.collection<EventDoc>(EVENTS).findOneAndUpdate(
      { _id: input.eventId, status: 'taken', 'lease.by': input.caller.id, 'lease.until': { $gt: at }, at: { $gt: cutoff(at) } },
      { $set: { 'lease.until': new Date(at.getTime() + LEASE_MS) } },
      { returnDocument: 'after', projection: { ...KNOWN_PROJECTION, shadow: 1 } },
    );
    if (!doc) return noEvent(input);
    if (!hasIntakeSeal(key, doc)) {
      await refuseUnsealed(db, deps.audit, doc._id, at, 'call');
      return { ok: false, code: 'no-event' };
    }
    // the actor on the live policy: an event whose actor no longer stands is not known
    const a = await standingActor(doc, { db, directory: snapshot.directory as Directory, now: at, testDb: db.databaseName === TEST_DB });
    if (!a.ok) return noEvent(input);
    streaks.delete(input.caller.id);
    const actor = auditActor(a.actor);
    // The handlers get the checked fields and the tools' own, nothing else (not even the seal).
    const known = Object.fromEntries(KNOWN_FIELDS.filter((f) => f in doc).map((f) => [f, doc[f]])) as KnownDoc;

    if (input.kind === 'read') {
      if (!(await underCap(db, doc._id, 'reads', CAPS.reads))) return { ok: false, code: 'cap-reached', message: CAP_MESSAGE.reads };
      return { ok: true, event: { id: doc._id, doc: known, actor: a.actor, claim: null }, actor };
    }

    // Inserted by the tools in shadow, and the mode is another: no act runs under it, and the event is closed.
    if (input.kind === 'act' && shadowBarred(deps.mode, doc)) {
      await db
        .collection<EventDoc>(EVENTS)
        .updateOne({ _id: doc._id, status: 'taken', 'lease.by': input.caller.id }, { $set: { status: 'failed', outcome: { kind: 'failed', code: 'shadow' }, lease: null, doneAt: at } });
      return { ok: false, code: 'unavailable', message: SHADOW_EVENT_MESSAGE };
    }

    // Act and end: one claim before anything acts, and before any cap is counted.
    const claim: ClaimKey = { eventId: doc._id, toolUseId: input.toolUseId };
    const c = await claimCall(db, { ...claim, tool: input.tool, by: input.caller.id, now: at, stamp: shadowStamp(deps.mode) });
    if (c.state === 'replay') return { ok: true, replay: c.result, actor, drafted: c.drafted };
    if (c.state === 'running') return { ok: false, code: 'unavailable', message: 'The same call is still running; nothing was done again.' };
    if (c.state === 'other-tool') return { ok: false, code: 'invalid-input', message: 'This tool_use_id was used for another tool; nothing was done.' };
    if (input.kind === 'act' && !(await underCap(db, doc._id, 'actions', CAPS.actions))) {
      await settleClaim(db, claim, toolError('cap-reached', CAP_MESSAGE.actions), at);
      return { ok: false, code: 'cap-reached', message: CAP_MESSAGE.actions };
    }
    return { ok: true, event: { id: doc._id, doc: known, actor: a.actor, claim }, actor };
  }

  async function inputError(input: EventCheckInput & { event: KnownEvent }): Promise<ToolResult | null> {
    const id = input.event.id;
    const db = deps.db();
    const events = db.collection<EventDoc>(EVENTS);
    // An invalid input was not a read or an action: give the count back.
    if (input.kind !== 'end') {
      const field = CAP_FIELD[input.kind];
      await events.updateOne({ _id: id, [`counters.${field}`]: { $gt: 0 } }, { $inc: { [`counters.${field}`]: -1 } });
    }
    // The one retry.
    if (await underCap(db, id, 'inputErrors', CAPS.inputErrors)) return null;
    await events.updateOne({ _id: id, status: 'taken', 'lease.by': input.caller.id }, { $set: { status: 'failed', outcome: { kind: 'failed', code: 'invalid-input' }, lease: null, doneAt: input.now } });
    return toolError('cap-reached', STOP_MESSAGE);
  }

  async function settle(input: EventCheckInput & { event: KnownEvent }, result: ToolResult, drafted: boolean): Promise<void> {
    if (input.event.claim) await settleClaim(deps.db(), input.event.claim, result, input.now, drafted);
  }

  return { check, inputError, settle };
}
