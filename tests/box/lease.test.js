// The one Ottis slot (docs/phase-2b.md §8): lease in box_state 'slot:ottis', release by callId, a second client waits at most 30 s then box-busy.
// Two clients over one fake collection (real Mongo: tests/db/box-lease.test.js), the fake box on 127.0.0.1.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { SLOT_ID, releaseSlot, takeSlot } from '../../harness/box/state.js';
import { FakeBoxState, fakeBox, fakeClock, input, keyFile, makeClient, message, sendJson, until } from './helpers.js';

async function setup(t, overrides) {
  const box = await fakeBox(overrides);
  const key = keyFile();
  t.after(async () => {
    await box.close();
    key.remove();
  });
  return { box, key };
}

/** A fake box whose /v1/messages answers only when the test says so. */
function holdingBox() {
  const waiting = [];
  return {
    waiting,
    handler: async (req, res) => {
      await new Promise((resolve) => waiting.push(resolve));
      sendJson(res, 200, message());
    },
    releaseAll: () => waiting.splice(0).forEach((r) => r()),
  };
}

const slotPolls = (state) => state.ops.filter((o) => o.op === 'findOneAndUpdate' && o.filter._id === SLOT_ID && o.filter.$or).length;

describe('the lease across two clients', () => {
  test('the holder runs; the other waits 30 s, polling gently, then box-busy; then the slot is free again', async (t) => {
    const hold = holdingBox();
    const { box, key } = await setup(t, { 'POST /v1/messages': hold.handler });
    t.after(hold.releaseAll);
    const state = new FakeBoxState();
    const clock = fakeClock();
    const start = clock.now();
    const loop = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'loop' });
    const tools = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'tools' });

    const first = loop.client.call(input('loop'));
    await until(() => hold.waiting.length === 1);
    const slot = state.doc(SLOT_ID);
    assert.equal(slot.holder, 'loop');
    assert.match(slot.callId, /^[0-9a-f-]{36}$/);
    assert.equal(slot.until.getTime(), start + 90_000 + 5_000, 'until = now + timeout + 5 s');

    const busy = await tools.client.call(input('summary'));
    assert.equal(busy.ok, false);
    assert.equal(busy.code, 'box-busy');
    assert.ok(clock.now() - start >= 30_000 && clock.now() - start < 32_000, 'waited 30 s');
    const polls = slotPolls(state);
    assert.ok(polls >= 10 && polls <= 25, `polled gently (${polls} tries)`);
    assert.equal(box.messages().length, 1, 'the second never sent');

    hold.releaseAll();
    assert.equal((await first).ok, true);
    assert.deepEqual(state.doc(SLOT_ID), { _id: SLOT_ID, holder: null, callId: null, until: null });

    const later = tools.client.call(input('summary'));
    await until(() => hold.waiting.length === 1);
    assert.equal(state.doc(SLOT_ID).holder, 'tools');
    hold.releaseAll();
    assert.equal((await later).ok, true);
    assert.equal(box.maxInFlight, 1);
  });

  test('a waiting caller gets the slot as soon as it is released', async (t) => {
    const hold = holdingBox();
    const { box, key } = await setup(t, { 'POST /v1/messages': hold.handler });
    t.after(hold.releaseAll);
    const state = new FakeBoxState();
    const clock = fakeClock();
    let sleeps = 0;
    // The holder's answer is let go at the third poll; each poll leaves real time for it to land.
    const sleep = async (ms) => {
      if (++sleeps === 3) hold.releaseAll();
      clock.advance(ms);
      await new Promise((r) => setTimeout(r, 25));
    };
    const a = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'loop' });
    const b = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'tools', sleep });
    const pa = a.client.call(input('loop'));
    await until(() => hold.waiting.length === 1);
    const pb = b.client.call(input('summary'));
    await until(() => hold.waiting.length === 1 && box.messages().length === 2);
    hold.releaseAll();
    const [ra, rb] = await Promise.all([pa, pb]);
    assert.equal(ra.ok, true);
    assert.equal(rb.ok, true);
    assert.equal(box.maxInFlight, 1);
  });

  test('many calls from two clients at once: one in flight at a time, all answered', async (t) => {
    const { box, key } = await setup(t, {
      'POST /v1/messages': async (req, res) => {
        await new Promise((r) => setTimeout(r, 30));
        sendJson(res, 200, message());
      },
    });
    const state = new FakeBoxState();
    // A clock that barely moves: the waiters poll (each poll leaves real time for the holder to
    // answer) and never reach their 30 s, however slow the machine.
    const clock = fakeClock();
    const sleep = async () => {
      clock.advance(1);
      await new Promise((r) => setTimeout(r, 10));
    };
    const a = makeClient({ lan: box.url, key: key.file, state, clock, sleep, holder: 'loop' });
    const b = makeClient({ lan: box.url, key: key.file, state, clock, sleep, holder: 'tools' });
    const results = await Promise.all([a, b, a, b, a, b].map((c, n) => c.client.call(input(n % 2 ? 'summary' : 'loop'))));
    assert.ok(results.every((r) => r.ok));
    assert.equal(box.messages().length, 6);
    assert.equal(box.maxInFlight, 1);
    assert.equal(state.doc(SLOT_ID).callId, null);
  });

  test('an expired lease is taken over', async (t) => {
    const { box, key } = await setup(t);
    const state = new FakeBoxState();
    const clock = fakeClock();
    state.docs.set(SLOT_ID, { _id: SLOT_ID, holder: 'loop', callId: 'stale-fake-call', until: new Date(clock.now() - 1) });
    const { client } = makeClient({ lan: box.url, key: key.file, state, clock });
    assert.equal((await client.call(input('summary'))).ok, true);
    assert.equal(clock.sleeps, 0, 'no wait');
  });

  test('a lease that expires while waiting is taken over then', async (t) => {
    const { box, key } = await setup(t);
    const state = new FakeBoxState();
    const clock = fakeClock();
    state.docs.set(SLOT_ID, { _id: SLOT_ID, holder: 'loop', callId: 'stuck-fake-call', until: new Date(clock.now() + 10_000) });
    const { client } = makeClient({ lan: box.url, key: key.file, state, clock });
    assert.equal((await client.call(input('summary'))).ok, true);
    assert.ok(clock.now() - Date.UTC(2026, 11, 9, 15) >= 10_000);
    assert.equal(state.doc(SLOT_ID).callId, null);
  });

  test('released after an answer (even an error) and after a pause seen after the wait; kept after a broken connection', async (t) => {
    const { box, key } = await setup(t, { 'POST /v1/messages': (req, res) => sendJson(res, 500, { error: { type: 'server_error' } }) });
    const { client, state, clock } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('loop'));
    assert.equal(state.doc(SLOT_ID).callId, null);
    box.handlers['POST /v1/messages'] = (req) => req.socket.destroy();
    await client.call(input('loop'));
    assert.notEqual(state.doc(SLOT_ID).callId, null, 'sent, then the connection broke: kept until it expires');
    clock.advance(95_000);
    // A pause lands while the call waits for the slot: it returns box-paused and frees the slot.
    state.docs.set('health', { _id: 'health', failures: 0, paused: false });
    let reads = 0;
    const findOne = state.findOne.bind(state);
    state.findOne = async (filter, options) => {
      if (filter._id === 'health' && ++reads === 2) state.docs.set('health', { _id: 'health', failures: 3, paused: true, cause: 'failures' });
      return findOne(filter, options);
    };
    assert.equal((await client.call(input('loop'))).code, 'box-paused');
    assert.equal(state.doc(SLOT_ID).callId, null);
  });

  test('a call that timed out keeps the slot: the other client gets it only when the lease expires', async (t) => {
    let first = true;
    const waiting = [];
    t.after(() => waiting.splice(0).forEach((r) => r()));
    const { box, key } = await setup(t, {
      'POST /v1/messages': async (req, res) => {
        if (first) {
          first = false;
          await new Promise((r) => waiting.push(r));
          return res.destroy();
        }
        sendJson(res, 200, message());
      },
    });
    const state = new FakeBoxState();
    const clock = fakeClock();
    const start = clock.now();
    const loop = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'loop', timeoutsMs: { loop: 500 } });
    const tools = makeClient({ lan: box.url, key: key.file, state, clock, holder: 'tools' });
    assert.equal((await loop.client.call(input('loop'))).reason, 'timeout');
    assert.equal(state.doc(SLOT_ID).holder, 'loop');
    const r = await tools.client.call(input('summary'));
    assert.equal(r.ok, true);
    assert.ok(clock.now() - start >= 500 + 5000, 'not before the lease ran out');
    assert.equal(box.maxInFlight, 2, 'the box may still run the first; the second waited for its lease');
  });

  test("the request's timeout is cut to fit inside the lease; the leased read is bounded", async (t) => {
    const { box, key } = await setup(t, {
      'POST /v1/messages': async (req, res) => {
        await new Promise((r) => setTimeout(r, 600));
        sendJson(res, 200, message());
      },
    });
    const { client, state, clock } = makeClient({ lan: box.url, key: key.file, timeoutsMs: { loop: 2000 } });
    // The read after the lease "takes" 1.5 s of the lease: 0.5 s is left for a 0.6 s answer.
    const findOne = state.findOne.bind(state);
    let slow = 1500;
    state.findOne = async (filter, options) => {
      if (options?.maxTimeMS) clock.advance(slow);
      return findOne(filter, options);
    };
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason], ['box-unavailable', 'timeout']);
    assert.deepEqual(
      state.ops.filter((o) => o.op === 'findOne' && o.options).map((o) => o.options),
      [{ maxTimeMS: 2000 }],
      'only the read inside the leased section is bounded',
    );
    // A read that ate the whole lease: nothing is sent, and the slot is freed.
    clock.advance(10_000);
    slow = 2000;
    const before = box.messages().length;
    const late = await client.call(input('loop'));
    assert.deepEqual([late.code, late.reason], ['box-busy', 'lease']);
    assert.equal(box.messages().length, before);
    assert.equal(state.doc(SLOT_ID).callId, null);
  });

  test('Mongo fails at the lease: unavailable (state), nothing sent', async (t) => {
    const { box, key } = await setup(t);
    const { client, state } = makeClient({ lan: box.url, key: key.file });
    state.failWhen = (op, filter) => filter._id === SLOT_ID;
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason], ['box-unavailable', 'state']);
    assert.equal(box.messages().length, 0);
  });

  test("a take whose reply is lost: the call fails (state), and the slot is released by its callId", async (t) => {
    const { box, key } = await setup(t);
    const { client, state } = makeClient({ lan: box.url, key: key.file });
    const findOneAndUpdate = state.findOneAndUpdate.bind(state);
    state.findOneAndUpdate = async (filter, update, options) => {
      const out = await findOneAndUpdate(filter, update, options);
      if (filter._id === SLOT_ID) throw new Error('fake: the reply was lost');
      return out;
    };
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason], ['box-unavailable', 'state']);
    assert.equal(box.messages().length, 0);
    assert.deepEqual(state.doc(SLOT_ID), { _id: SLOT_ID, holder: null, callId: null, until: null }, 'not left held until it expires');
  });
});

describe('the slot operations', () => {
  test('taken when free or expired; released only by its callId', async () => {
    const state = new FakeBoxState();
    const now = new Date(Date.UTC(2026, 11, 9, 15));
    const until = new Date(now.getTime() + 95_000);
    assert.equal(await takeSlot(state, { holder: 'loop', callId: 'fake-call-a', now, until }), true, 'created');
    assert.equal(await takeSlot(state, { holder: 'tools', callId: 'fake-call-b', now, until }), false, 'held');
    await releaseSlot(state, 'fake-call-b');
    assert.equal(state.doc(SLOT_ID).callId, 'fake-call-a', 'a stranger cannot release it');
    assert.equal(await takeSlot(state, { holder: 'tools', callId: 'fake-call-b', now: new Date(until.getTime() + 1), until: new Date(until.getTime() + 95_001) }), true, 'expired');
    await releaseSlot(state, 'fake-call-a');
    assert.equal(state.doc(SLOT_ID).callId, 'fake-call-b', 'the old holder cannot free the new lease');
    await releaseSlot(state, 'fake-call-b');
    assert.deepEqual(state.doc(SLOT_ID), { _id: SLOT_ID, holder: null, callId: null, until: null });
    assert.equal(await takeSlot(state, { holder: 'loop', callId: 'fake-call-c', now, until }), true, 'free again');
  });

  test('a retried take by the same call is idempotent; another call still cannot take it', async () => {
    const state = new FakeBoxState();
    const now = new Date(Date.UTC(2026, 11, 9, 15));
    const until = new Date(now.getTime() + 95_000);
    assert.equal(await takeSlot(state, { holder: 'loop', callId: 'fake-call-a', now, until }), true);
    assert.equal(await takeSlot(state, { holder: 'loop', callId: 'fake-call-a', now, until }), true, 'the retry');
    assert.equal(await takeSlot(state, { holder: 'tools', callId: 'fake-call-b', now, until }), false);
    assert.equal(state.doc(SLOT_ID).callId, 'fake-call-a');
  });
});
