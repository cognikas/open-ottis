// Relays held because their session was offline (rule:relay.session-offline) are decided again once that session's
// inbox read has answered: at most 20 a read, oldest first, one pass per session at a time; nothing is decided while
// Ottis is stopped; other holds and other sessions' relays are never released by a read.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveSealKey, intakeSeal } from '../../tools/events/seal.ts';
import { TARGET_MAX, TARGET_WINDOW_MS } from '../../tools/handlers/limits.ts';
import { OFFLINE_RULE, RELEASES_PER_READ } from '../../tools/session/release.ts';
import { HASH_KEY } from './helpers.js';
import { RAW_ONLY, SESSION, sessionEnv, WA } from './session-helpers.js';

const sealKey = deriveSealKey(HASH_KEY);

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

/** The owner has a message of the fake group relayed to fake-builder, which has not read its inbox: held. Its event is stored and sealed as intake leaves it. */
async function heldRelay(t, body = 'Fake update for the builder.') {
  const m = t.s.message(WA.group, { body });
  const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that to fake-builder', seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
  // As the live listener stores it (the harness's injector source is read back on the test database only).
  const stored = t.events().find((e) => e._id === ev.id);
  stored.source = 'listener';
  stored.seal = { intake: intakeSeal(sealKey, stored) };
  const out = await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: SESSION }, ev);
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  const row = out.action();
  assert.deepEqual([row.status, row.ruleId], ['held', OFFLINE_RULE]);
  return { row, ev, body };
}

/** Reads the inbox (so the session is online), and waits for the release that follows the answer. */
async function read(t, token) {
  const r = await t.inbox('', token);
  assert.equal(r.status, 200, r.text);
  await t.api.release.idle();
  return r;
}

const released = (t) => t.audits.filter((a) => a.type === 'action.redecided' && a.by === 'release');

describe('relays held while the session was offline, released when it reads its inbox (the ruling)', () => {
  test('after the read has answered: decided again as held, delivered once, audited as a release', async () => {
    await withEnv({}, async (t) => {
      const { row, body } = await heldRelay(t);
      assert.deepEqual(t.items(), [], 'nothing in the inbox while held');
      const first = await read(t);
      assert.deepEqual(first.json.items, [], 'never inside the read itself');
      assert.equal(row.status, 'delivered', 'decided again, now that the session is online');
      assert.equal(t.items().length, 1);
      assert.equal(t.items()[0].text, body);
      assert.deepEqual(
        released(t).map((a) => [a.eventId, a.toolUseId, a.by]),
        [[row.eventId, row.toolUseId, 'release']],
      );
      const second = await read(t);
      assert.deepEqual(second.json.items.map((i) => i.text), [body], 'the next read gets it');
      assert.equal(t.items().length, 1, 'and only once');
      assert.equal(released(t).length, 1);
    });
  });

  test('with Ottis stopped: nothing is decided; they stay held by the same rule until a read after it runs again', async () => {
    await withEnv({}, async (t) => {
      const { row } = await heldRelay(t);
      t.s.mem.docs('ottistools_state')[0].running = false;
      await read(t);
      assert.deepEqual([row.status, row.ruleId], ['held', OFFLINE_RULE]);
      assert.deepEqual(released(t), []);
      t.s.mem.docs('ottistools_state')[0].running = true;
      await read(t);
      assert.equal(row.status, 'delivered');
    });
  });

  test(`at most ${RELEASES_PER_READ} a read and what the session's window still takes (${TARGET_MAX} in 10 minutes), oldest first: none refused for the rate`, async () => {
    assert.ok(TARGET_MAX <= RELEASES_PER_READ);
    await withEnv({}, async (t) => {
      const rows = [];
      for (let i = 0; i < TARGET_MAX + 2; i++) {
        t.s.clock.now = new Date(t.s.clock.now.getTime() + 1000);
        rows.push((await heldRelay(t, `Fake update ${i}.`)).row);
      }
      await read(t);
      assert.deepEqual(rows.map((r) => r.status), [...Array(TARGET_MAX).fill('delivered'), 'held', 'held']);
      await read(t);
      assert.deepEqual(rows.slice(TARGET_MAX).map((r) => r.status), ['held', 'held'], 'the window is full: they wait');
      t.s.clock.now = new Date(t.s.clock.now.getTime() + TARGET_WINDOW_MS + 1000);
      await read(t);
      assert.ok(rows.every((r) => r.status === 'delivered'));
      assert.equal(released(t).length, TARGET_MAX + 2);
      assert.ok(released(t).every((a) => a.outcome === 'ok'));
    });
  });

  test('a read by a token that cannot read relay items releases nothing; one that can, does', async () => {
    await withEnv({}, async (t) => {
      const { row } = await heldRelay(t);
      await read(t, RAW_ONLY.ask);
      assert.equal(row.status, 'held', 'it would never see the item');
      assert.deepEqual(released(t), []);
      await read(t, RAW_ONLY.relay);
      assert.equal(row.status, 'delivered');
    });
  });

  test('two reads at once share one pass: each relay is decided once', async () => {
    await withEnv({}, async (t) => {
      await heldRelay(t, 'Fake one.');
      await heldRelay(t, 'Fake two.');
      await Promise.all([t.inbox(''), t.inbox('', RAW_ONLY.relay)]);
      await t.api.release.idle();
      assert.equal(released(t).length, 2);
      assert.equal(t.items().length, 2);
    });
  });

  test("another hold, and another session's held relay, are never released by this session's read", async () => {
    await withEnv({}, async (t) => {
      const other = (await heldRelay(t, 'Fake held by another rule.')).row;
      other.ruleId = 'rule:relay.fake-other-hold';
      const elsewhere = (await heldRelay(t, 'Fake held for another session.')).row;
      elsewhere.chatId = 'session:fake-other';
      elsewhere.proposed.to.id = 'session:fake-other';
      await read(t);
      assert.equal(other.status, 'held');
      assert.equal(elsewhere.status, 'held');
      assert.deepEqual(released(t), []);
    });
  });

  test('an event that no longer reads back (its seal broken) is left held, for its 24 h expiry', async () => {
    await withEnv({}, async (t) => {
      const { row, ev } = await heldRelay(t);
      t.events().find((e) => e._id === ev.id).raw.body = 'changed after intake';
      await read(t);
      assert.equal(row.status, 'held');
      assert.deepEqual(released(t), []);
    });
  });
});
