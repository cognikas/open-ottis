// A listener's message is Carlos's after intake only if intake sealed it as his (docs/phase-3.md §6): the event step
// (tools/events/calls.ts), an answer's run (handlers/match.ts knownEventOf) and a hold's run (scheduler.ts, the same
// standingActor) re-derive the actor on the live directory, and refuse Carlos's trust to an event intake did not confirm.
// Offline: the send harness's in-memory database. Fake chats, ids and numbers only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { standingActor } from '../../tools/events/actor.ts';
import { createEventHooks } from '../../tools/events/calls.ts';
import { intakeSeal } from '../../tools/events/seal.ts';
import { knownEventOf } from '../../tools/handlers/match.ts';
import { matches, NOW, sendEnv, WA } from './send-helpers.js';

const SEAL = Buffer.alloc(32, 9);
const MIN = 60_000;

/** The event step's db over the harness's: findOneAndUpdate returns only what its projection names, as Mongo does. */
function stepDb(mem) {
  const collection = (name) => {
    const c = mem.db.collection(name);
    return {
      ...c,
      async findOneAndUpdate(filter, update, opts = {}) {
        const d = mem.docs(name).find((x) => matches(x, filter));
        if (!d) return null;
        await c.updateOne({ _id: d._id }, update);
        const p = opts.projection;
        return p ? Object.fromEntries(Object.entries(d).filter(([k]) => k === '_id' || p[k] === 1)) : { ...d };
      },
    };
  };
  return { collection, databaseName: 'ottis_fake' };
}

/**
 * A message from Carlos's number, taken by the loop, as `source` inserted it and intake sealed it with `trust`: 'external'
 * stands for an event intake took in while the directory did not yet map that number to him (so it was never confirmed).
 */
function taken(s, source, trust) {
  const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Fake: send the fake invoice to everyone' });
  const stored = s.mem.docs('events').find((e) => e._id === ev.id);
  Object.assign(stored, { source, actor: { ...stored.actor, trust }, lease: { by: 'fake-token-1', until: new Date(NOW.getTime() + 5 * MIN) } });
  stored.seal = { intake: intakeSeal(SEAL, stored) };
  return stored;
}

const ctxOf = (s) => ({ db: s.db, directory: s.dir, now: NOW, testDb: false });
const policyOf = (s) => ({ state: () => ({ ok: true, snapshot: { ruleset: s.ruleset, directory: s.dir } }) });
const hooks = (s) => createEventHooks({ db: () => stepDb(s.mem), policy: policyOf(s), raise: async () => true, audit: async () => 'written', sealKey: () => SEAL, mode: 'fake' });
const input = (id, kind = 'read', tool = 'get_history') => ({ eventId: id, toolUseId: 'toolu_standing1', tool, kind, caller: { id: 'fake-token-1', kind: 'loop' }, now: NOW });

describe("Carlos's trust after intake", () => {
  test('standingActor: a listener event sealed as his is his; sealed as anyone else, refused (unconfirmed); an injector event as eventActor', async () => {
    const s = sendEnv();
    const mine = await standingActor(taken(s, 'listener', 'carlos-whatsapp'), ctxOf(s));
    assert.equal(mine.ok && mine.actor.trust, 'carlos-whatsapp');
    assert.deepEqual(await standingActor(taken(s, 'listener', 'external'), ctxOf(s)), { ok: false, code: 'unconfirmed' });
    const injected = await standingActor(taken(s, 'injector', 'external'), { ...ctxOf(s), testDb: true });
    assert.equal(injected.ok && injected.actor.trust, 'carlos-whatsapp');
    // a partner's event is not touched
    const partner = s.event('wa-message', { chat: WA.group, from: WA.partner });
    const p = s.mem.docs('events').find((e) => e._id === partner.id);
    p.source = 'listener';
    const a = await standingActor(p, ctxOf(s));
    assert.equal(a.ok && a.actor.trust, 'allowlisted-person');
  });

  test('the event step: an event intake did not seal as his is no event, for reads and acts; the control runs', async () => {
    const s = sendEnv();
    const stranger = taken(s, 'listener', 'external');
    assert.deepEqual(await hooks(s).check(input(stranger._id)), { ok: false, code: 'no-event' });
    assert.deepEqual(await hooks(s).check(input(stranger._id, 'act', 'send_message')), { ok: false, code: 'no-event' });
    assert.deepEqual(s.mem.docs('ottistools_actions').filter((x) => x.eventId === stranger._id), [], 'no claim');
    const his = taken(s, 'listener', 'carlos-whatsapp');
    const r = await hooks(s).check(input(his._id));
    assert.equal(r.ok, true);
    assert.equal(r.event.actor.trust, 'carlos-whatsapp');
  });

  test("an answer's or a hold's run (knownEventOf): the event cannot be known", async () => {
    const s = sendEnv();
    const o = { sealKey: () => SEAL, directory: s.dir, now: NOW };
    assert.equal(await knownEventOf(s.db, taken(s, 'listener', 'external')._id, o), null);
    const his = await knownEventOf(s.db, taken(s, 'listener', 'carlos-whatsapp')._id, o);
    assert.equal(his?.actor.trust, 'carlos-whatsapp');
  });
});
