// The loop's event endpoints (docs/phase-2b.md §3, §4.4), loop token only: take, lease, model-call, done; each change is one conditional update bound to the caller's token id.
// An event that is not this caller's live one is 404 no-event; each endpoint checks the intake seal (seal.ts), and a bad one fails as refused-insert.
// A `taken` event whose lease ran out fails (lease-expired) at the next take, never queued again: its calls were made under it, so it must not run twice.
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { Route, RouteContext } from '../app.ts';
import { EVENT_ID } from '../audit.ts';
import type { AuditWriter } from '../audit.ts';
import { DEFAULT_MESSAGES } from '../errors.ts';
import { toolsAjv } from '../defs/validate.ts';
import { sendBytes, sendJson } from '../http.ts';
import { refuseUnsealed } from './calls.ts';
import { CAPS, cutoff, EVENTS, LEASE_MS, OUTCOME_KINDS } from './model.ts';
import type { EventDoc } from './model.ts';
import { hasIntakeSeal, SEALED_PROJECTION } from './seal.ts';
import type { SealKey } from './seal.ts';

const EVENT_ID_RE = new RegExp(EVENT_ID);
const NO_EVENT = { error: 'no-event', message: DEFAULT_MESSAGES['no-event'] };
/** At most one tools.lease-expired alert an hour (each lapse is in the audit). */
export const LEASE_ALERT_MS = 60 * 60 * 1000;
/** Events a take may refuse (bad seals) before it answers 204 for now. */
const TAKE_TRIES = 25;
const LAPSED_BATCH = 50;

const checkDone = toolsAjv().compile({
  type: 'object',
  additionalProperties: false,
  required: ['outcome'],
  properties: {
    outcome: { enum: [...OUTCOME_KINDS] },
    code: { type: 'string', maxLength: 60, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' },
  },
});

const leaseUntil = (now: Date) => new Date(now.getTime() + LEASE_MS);

/** Marks events older than 24 h expired, without acting. */
async function expireOld(db: Db, now: Date): Promise<void> {
  await db.collection<EventDoc>(EVENTS).updateMany({ status: { $in: ['queued', 'taken'] }, at: { $lte: cutoff(now) } }, { $set: { status: 'expired', lease: null, doneAt: now } });
}

/** The filter for "this caller's live, recent event". */
const live = (id: string, by: string, now: Date) => ({ _id: id, status: 'taken' as const, 'lease.by': by, 'lease.until': { $gt: now }, at: { $gt: cutoff(now) } });

const eventParam = (ctx: RouteContext): string | null => {
  const id = ctx.params.eventId;
  return typeof id === 'string' && id.length <= 30 && EVENT_ID_RE.test(id) ? id : null;
};

export interface EventRoutesDeps {
  db: () => Db;
  audit: AuditWriter;
  raise: RaiseAlert;
  sealKey: SealKey;
}

export function eventRoutes(deps: EventRoutesDeps): Route[] {
  const loop = { kind: 'loop', scope: 'tools:loop' } as const;
  let leaseAlertAt = Number.NEGATIVE_INFINITY;

  /** Fails the taken events whose lease ran out, one by one (each audited). One without a valid intake seal is refused-insert, with no lease-expired entry. */
  async function failLapsed(db: Db, key: Buffer, now: Date): Promise<void> {
    const events = db.collection<EventDoc>(EVENTS);
    const lapsed = await events.find({ status: 'taken', 'lease.until': { $lte: now } }, { projection: { ...SEALED_PROJECTION, lease: 1 } }).limit(LAPSED_BATCH).toArray();
    let failed = 0;
    let tokenId: string | undefined;
    for (const e of lapsed) {
      if (!hasIntakeSeal(key, e)) {
        await refuseUnsealed(db, deps.audit, e._id, now, 'take');
        continue;
      }
      const r = await events.updateOne({ _id: e._id, status: 'taken', 'lease.until': { $lte: now } }, { $set: { status: 'failed', outcome: { kind: 'failed', code: 'lease-expired' }, lease: null, doneAt: now } });
      if (r.modifiedCount !== 1) continue;
      failed += 1;
      tokenId = e.lease?.by;
      await deps.audit({ at: now, type: 'event.lease-expired', eventId: e._id, ...(e.lease?.by ? { caller: { tokenId: e.lease.by, kind: 'loop' } } : {}) });
    }
    if (failed > 0 && now.getTime() - leaseAlertAt >= LEASE_ALERT_MS) {
      if (await deps.raise('tools.lease-expired', { count: failed, ...(tokenId ? { tokenId } : {}) })) leaseAlertAt = now.getTime();
    }
  }

  /** This caller's live event with a valid intake seal, or null (one with a bad seal is failed now). */
  async function held(db: Db, key: Buffer, id: string, by: string, now: Date, where: 'lease' | 'model-call'): Promise<EventDoc | null> {
    const doc = await db.collection<EventDoc>(EVENTS).findOne(live(id, by, now), { projection: SEALED_PROJECTION });
    if (!doc) return null;
    if (hasIntakeSeal(key, doc)) return doc;
    await refuseUnsealed(db, deps.audit, id, now, where);
    return null;
  }

  return [
    {
      name: 'events.take',
      method: 'POST',
      path: 'events/take',
      ...loop,
      body: 'none',
      handle: async ({ res, caller, now }) => {
        const key = deps.sealKey(); // throws: 503, nothing taken
        const d = deps.db();
        const events = d.collection<EventDoc>(EVENTS);
        await expireOld(d, now);
        await failLapsed(d, key, now);
        for (let i = 0; i < TAKE_TRIES; i++) {
          const doc = await events.findOneAndUpdate(
            { status: 'queued', at: { $gt: cutoff(now) } },
            { $set: { status: 'taken', lease: { by: caller.id, until: leaseUntil(now) }, takenAt: now } },
            { sort: { at: 1 }, returnDocument: 'after', projection: { ...SEALED_PROJECTION, lease: 1 } },
          );
          if (!doc || !doc.lease) break;
          // An event intake did not seal (inserted already queued, or changed since) is never served.
          if (!hasIntakeSeal(key, doc)) {
            await refuseUnsealed(d, deps.audit, doc._id, now, 'take');
            continue;
          }
          return sendJson(res, 200, { event_id: doc._id, view: doc.view ?? null, lease_until: doc.lease.until.toISOString() });
        }
        sendBytes(res, 204, Buffer.alloc(0), {});
      },
    },
    {
      name: 'events.lease',
      method: 'POST',
      path: 'events/:eventId/lease',
      ...loop,
      body: 'none',
      handle: async (ctx) => {
        const id = eventParam(ctx);
        if (!id) return sendJson(ctx.res, 404, NO_EVENT);
        const key = deps.sealKey();
        const d = deps.db();
        await expireOld(d, ctx.now);
        if (!(await held(d, key, id, ctx.caller.id, ctx.now, 'lease'))) return sendJson(ctx.res, 404, NO_EVENT);
        const doc = await d.collection<EventDoc>(EVENTS).findOneAndUpdate(live(id, ctx.caller.id, ctx.now), { $set: { 'lease.until': leaseUntil(ctx.now) } }, { returnDocument: 'after', projection: { _id: 1, lease: 1 } });
        if (!doc || !doc.lease) return sendJson(ctx.res, 404, NO_EVENT);
        sendJson(ctx.res, 200, { event_id: doc._id, lease_until: doc.lease.until.toISOString() });
      },
    },
    {
      name: 'events.model-call',
      method: 'POST',
      path: 'events/:eventId/model-call',
      ...loop,
      body: 'none',
      handle: async (ctx) => {
        const id = eventParam(ctx);
        if (!id) return sendJson(ctx.res, 404, NO_EVENT);
        const key = deps.sealKey();
        const d = deps.db();
        if (!(await held(d, key, id, ctx.caller.id, ctx.now, 'model-call'))) return sendJson(ctx.res, 404, NO_EVENT);
        const doc = await d.collection<EventDoc>(EVENTS).findOneAndUpdate(
          { ...live(id, ctx.caller.id, ctx.now), 'counters.modelCalls': { $not: { $gte: CAPS.modelCalls } } },
          { $inc: { 'counters.modelCalls': 1 }, $set: { 'lease.until': leaseUntil(ctx.now) } },
          { returnDocument: 'after', projection: { _id: 1, lease: 1, counters: 1 } },
        );
        if (doc?.lease) {
          const n = doc.counters?.modelCalls ?? 0;
          return sendJson(ctx.res, 200, { model_calls: n, remaining: Math.max(0, CAPS.modelCalls - n), lease_until: doc.lease.until.toISOString() });
        }
        // Not counted: either the cap (the event is still this caller's) or no event at all.
        const still = await d.collection<EventDoc>(EVENTS).findOne(live(id, ctx.caller.id, ctx.now), { projection: { _id: 1 } });
        if (still) return sendJson(ctx.res, 409, { error: 'cap-reached', message: `This event has used its ${CAPS.modelCalls} model calls.` });
        sendJson(ctx.res, 404, NO_EVENT);
      },
    },
    {
      name: 'events.done',
      method: 'POST',
      path: 'events/:eventId/done',
      ...loop,
      body: 'json',
      handle: async (ctx) => {
        const id = eventParam(ctx);
        if (!id) return sendJson(ctx.res, 404, NO_EVENT);
        if (!checkDone(ctx.body)) return sendJson(ctx.res, 400, { error: 'bad-request', message: 'The body must be {outcome, code?}: an outcome of 4.1 and a short code.' });
        const { outcome, code } = ctx.body as { outcome: (typeof OUTCOME_KINDS)[number]; code?: string };
        const status = outcome === 'failed' ? 'failed' : 'done';
        const key = deps.sealKey();
        const d = deps.db();
        const events = d.collection<EventDoc>(EVENTS);
        // Only from `taken` by this caller; a lease that just ran out may still close it, until a take fails it.
        const mine = { _id: id, status: 'taken' as const, 'lease.by': ctx.caller.id, at: { $gt: cutoff(ctx.now) } };
        const doc = await events.findOne(mine, { projection: SEALED_PROJECTION });
        if (!doc) return sendJson(ctx.res, 404, NO_EVENT);
        if (!hasIntakeSeal(key, doc)) {
          await refuseUnsealed(d, deps.audit, id, ctx.now, 'done');
          return sendJson(ctx.res, 404, NO_EVENT);
        }
        const r = await events.updateOne(mine, { $set: { status, outcome: { kind: outcome, ...(code ? { code } : {}) }, lease: null, doneAt: ctx.now } });
        if (r.modifiedCount !== 1) return sendJson(ctx.res, 404, NO_EVENT);
        sendJson(ctx.res, 200, { event_id: id, status });
      },
    },
  ];
}
