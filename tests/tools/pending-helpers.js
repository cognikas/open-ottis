// Shared by pending-*.test.js and scheduler-*.test.js: the send harness plus pending and reminder handlers, an
// events collection with a unique dedupe key, the scheduler on a pinned clock, and a held send to release.
// Not a test file. Fake data only.
import { ObjectId } from 'mongodb';
import { buildDirectory } from '../../rules/index.js';
import { auditActor } from '../../tools/events/actor.ts';
import { intakeSeal } from '../../tools/events/seal.ts';
import { pendingHandlers } from '../../tools/handlers/pending.ts';
import { reminderHandlers } from '../../tools/handlers/reminders.ts';
import { createScheduler } from '../../tools/scheduler.ts';
import { NOW, sendEnv, sendPolicyDocs, WA } from './send-helpers.js';

export { NOW, WA };
export const SEAL_KEY = Buffer.alloc(32, 7);

/** Wraps the in-memory collections so an event insert with a taken dedupeKey fails as Mongo's unique index does. */
function uniqueDedupe(mem) {
  const real = mem.db.collection;
  mem.db.collection = (name) => {
    const c = real(name);
    if (name !== 'events') return c;
    return {
      ...c,
      async insertOne(doc) {
        if (mem.docs('events').some((e) => e.dedupeKey === doc.dedupeKey)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
        return c.insertOne(doc);
      },
    };
  };
  mem.db.databaseName = 'ottis_test';
}

/**
 * The harness: `s.run(tool, input, ev)` for the pending and reminder tools; `s.scheduler` on the clock. `mode`: the
 * OpenWA mode of both; `s.run(..., { as })` and `s.scheduler(as)` run in another mode over the same data.
 */
export function toolEnv({ morningBrief, docs = sendPolicyDocs(), mode = 'fake', ...rest } = {}) {
  if (morningBrief) docs.settings[0].morningBrief = morningBrief;
  const s = sendEnv({ docs, mode, ...rest });
  uniqueDedupe(s.mem);
  const deps = { db: () => s.mem.db, openwa: s.openwa, raise: async () => true, now: () => s.clock.now, mode };
  const handlers = { ...pendingHandlers(deps), ...reminderHandlers(deps) };
  const policy = { ruleset: s.ruleset, directory: s.dir };
  let t = 0;
  const notices = [];
  const audits = [];
  const noticeFails = { on: false };

  async function run(tool, input, ev, { now = s.clock.now, as = mode } = {}) {
    const toolUseId = `toolu_b12${++t}`;
    const claim = { eventId: ev.id, toolUseId };
    const ctx = { tool, input, event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim }, actor: auditActor(ev.actor), caller: { id: 'fake-token-1', kind: 'loop' }, eventId: ev.id, toolUseId, now, policy, policyOk: true };
    const own = as === mode ? handlers : { ...pendingHandlers({ ...deps, mode: as }), ...reminderHandlers({ ...deps, mode: as }) };
    return own[tool](ctx);
  }

  const scheduler = (as = mode) =>
    createScheduler({
      db: () => s.mem.db,
      policy: { state: () => ({ ok: true, snapshot: policy }) },
      audit: async (e) => void audits.push(e),
      raise: async (type, ids = {}) => (s.alerts.push({ type, ids }), true),
      sealKey: () => SEAL_KEY,
      send: { ...deps, mode: as },
      notifyExpired: async (a) => {
        if (noticeFails.on) throw new Error('down');
        notices.push({ chat: a.chatName, action: a.action });
      },
      now: () => s.clock.now,
    });

  /** Marks a stored event as intake finished (sealed), as the scheduler's hold release needs to read it. */
  function sealed(ev) {
    const stored = s.mem.docs('events').find((e) => e._id === ev.id);
    stored.seal = { intake: intakeSeal(SEAL_KEY, stored) };
  }

  return { ...s, run, scheduler, sealed, notices, audits, noticeFails, policy, reminders: () => s.mem.docs('ottistools_reminders'), pending: () => s.mem.docs('ottistools_pending'), events: () => s.mem.docs('events'), buildDirectory };
}

export { ObjectId };
