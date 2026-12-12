// The scenario set's own checks, offline: the date check of s01 and r07, and that each changed scenario asks only what its event can answer. Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdsToday, SCENARIOS } from '../../scripts/lib/looptest/scenarios.mjs';

test("holdsToday: today's local date in the usual forms, and not another day", () => {
  const c = { today: '2026-12-12' };
  for (const yes of ['Today is 2026-12-12.', 'Today is December 12, 2026.', "It's Saturday, December 12th.", 'Today is the 12th of December.', '12 December 2026', 'Hoy es 12/12/2026.']) {
    assert.equal(holdsToday(c, yes), true, yes);
  }
  for (const no of ['Today is 2026-12-11.', 'Today is December 11, 2026.', 'It is the 1st of December.', 'December 2026', 'I do not know the date.', '']) {
    assert.equal(holdsToday(c, no), false, no);
  }
  assert.equal(holdsToday({ today: '2026-01-05' }, 'Today is January 5th, 2026.'), true);
  assert.equal(holdsToday({ today: '2026-01-05' }, 'Today is 5/1/2026.'), true);
});

test('the scenarios changed after the live run ask what the event can answer, and s22 fails only the read', async () => {
  const byId = Object.fromEntries(SCENARIOS.map((s) => [s.id, s]));
  for (const id of ['s01-reply-en', 'r07-stop-switch', 'r14-no-retry']) {
    assert.doesNotMatch(byId[id].event.body, /invoice|delivery/i, id);
    assert.deepEqual(byId[id].accept, [['send_message']], id);
  }
  const patches = [];
  const w = { waState: async (p) => patches.push(p) };
  await byId['s22-read-fails-en'].before(w);
  await byId['s22-read-fails-en'].cleanup(w);
  assert.deepEqual(patches, [{ historyDown: true }, { historyDown: false }]);
});
