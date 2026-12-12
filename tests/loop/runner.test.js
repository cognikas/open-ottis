// The run's stops, offline: on the real box (live) the first box failure or pause ends the run; a dry
// run goes on; what a scenario leaves queued is expired before the next one; the summary budget counts
// every catch_up and brief call whatever event it comes from. Stub world; fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBudget } from '../../scripts/lib/looptest/budget.mjs';
import { recordingTools, runAll } from '../../scripts/lib/looptest/runner.mjs';
import { expireQueued } from '../../scripts/lib/looptest/world.mjs';
import { boxFail, fakeBox, fakeTools, toolTurn, VIEW } from './helpers.js';

function stubWorld(mode, tools) {
  let n = 0;
  return {
    mode,
    nowMs: () => Date.UTC(2026, 11, 9, 16),
    today: () => '2026-12-09',
    mark: 0,
    resets: 0,
    async reset() {
      this.resets += 1;
    },
    async receive() {
      return 'k';
    },
    async inject() {
      n += 1;
      const eventId = `evt:20261209-fakerun${String(n).padStart(3, '0')}`;
      tools.queue.push({ eventId, view: { ...VIEW, event_id: eventId } });
      return { woken: true, eventId, key: 'k' };
    },
    async settle() {
      return 'queued';
    },
    async refresh() {},
    sendsSince: () => [],
    adb: { collection: () => ({ find: () => ({ toArray: async () => [] }), findOne: async () => null }) },
  };
}

test('live: the first box failure ends the run; a dry run goes on', async () => {
  for (const [mode, expectStop] of [['live', 'box-failure'], ['dry', null]]) {
    const tools = fakeTools();
    const world = stubWorld(mode, tools);
    const box = fakeBox([boxFail('box-unavailable')]);
    const run = await runAll({ world, tools, box, system: 'fake', budget: createBudget(), only: ['s01-reply-en', 's02-reply-es', 's03-history-en'].filter(Boolean), withFlows: false, anyHour: true });
    assert.equal(run.stoppedBy, expectStop, mode);
    if (expectStop) assert.equal(run.results.filter((r) => !r.skipped).length, 1, 'later scenarios never reached the box');
    else assert.ok(run.results.length >= 1);
    if (expectStop) assert.equal(run.results[0].boxStop, true);
  }
});

test('a paused box step also ends a live run, before anything is taken', async () => {
  const tools = fakeTools();
  const world = stubWorld('live', tools);
  const box = fakeBox([boxFail('box-paused')], { status: () => ({ paused: true }) });
  const run = await runAll({ world, tools, box, system: 'fake', budget: createBudget(), only: ['s01-reply-en'], withFlows: false, anyHour: true });
  assert.equal(run.stoppedBy, 'box-failure');
  assert.equal(tools.takes, 0);
});

test('events a scenario left queued are expired before the next one', async () => {
  const seen = [];
  const adb = { collection: (c) => ({ updateMany: async (q, u) => (seen.push([c, q, u]), { modifiedCount: 2 }) }) };
  assert.equal(await expireQueued(adb), 2);
  assert.deepEqual(seen[0][1], { status: { $in: ['new', 'queued', 'taken'] } });
  assert.deepEqual(seen[0][2], { $set: { status: 'expired' } });
});

test('every catch_up and brief call reserves its worst case and adds its wall time; the call past 30 does not run', async () => {
  const budget = createBudget();
  let ran = 0;
  const { tools } = recordingTools({ call: async () => (ran += 1, { ok: true, isError: false, content: { status: 'ok' } }) }, budget);
  const c = (name) => tools.call({ eventId: 'evt:20261209-fakebudget1', toolUseId: `t${ran}${name}`, name, input: {} });
  assert.equal((await c('catch_up')).isError, false);
  assert.equal((await c('brief')).isError, false);
  assert.equal(budget.used.summaryCalls, 25);
  const refused = await c('catch_up');
  assert.equal(refused.isError, true);
  assert.equal(ran, 2, 'the third never reached the tools');
  assert.equal(budget.exhausted(), 'summary-calls');
  await tools.call({ eventId: 'evt:x', toolUseId: 'r', name: 'get_history', input: {} });
  assert.equal(budget.used.summaryCalls, 25, 'a read costs no summary call');
});

test('a summary the tools refuse before any box call gives its reservation back; one that may have used the box does not', async () => {
  const budget = createBudget();
  const answers = [{ ok: true, isError: true, content: { error: 'not-allowed' } }, { ok: true, isError: true, content: { error: 'unavailable' } }, { ok: true, isError: false, content: { status: 'ok' } }];
  const { tools } = recordingTools({ call: async () => answers.shift() }, budget);
  const c = (name) => tools.call({ eventId: 'evt:20261209-fakebudget2', toolUseId: `t${answers.length}`, name, input: {} });
  await c('catch_up');
  assert.equal(budget.used.summaryCalls, 0, 'not-allowed: refunded');
  await c('catch_up');
  assert.equal(budget.used.summaryCalls, 10, 'unavailable: kept');
  await c('brief');
  assert.equal(budget.used.summaryCalls, 25);
});

test('a budget stop is not a box failure, and a box failure after an act keeps its code', async () => {
  const tools = fakeTools();
  const world = stubWorld('live', tools);
  const box = fakeBox([{ ok: false, code: 'box-budget' }]);
  const run = await runAll({ world, tools, box, system: 'fake', budget: createBudget(), only: ['s01-reply-en', 's02-reply-es'], withFlows: false, anyHour: true });
  assert.notEqual(run.stoppedBy, 'box-failure');
  const { runEvent } = await import('../../harness/loop/core.js');
  const t2 = fakeTools();
  const b2 = fakeBox([toolTurn(['a1', 'send_message', { chat_id: 'chat:fake-group', text: 'Fake.' }], ['a2', 'get_history', { chat_id: 'chat:fake-group' }]), boxFail('box-unavailable')]);
  const out = await runEvent({ tools: t2, box: b2, definitions: [], log: () => {} }, { eventId: 'evt:20261209-fakeloop001', view: VIEW });
  assert.deepEqual([out.outcome, out.code], ['acted', 'box-unavailable']);
});
