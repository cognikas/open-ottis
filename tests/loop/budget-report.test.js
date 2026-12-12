// The box budget and the report of the 2B run, offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBudget } from '../../scripts/lib/looptest/budget.mjs';
import { lines, summarize } from '../../scripts/lib/looptest/report.mjs';
import { createFakeModel } from '../../scripts/lib/looptest/fake-model.mjs';

const ok = { ok: true, stopReason: 'end_turn', content: [], usage: {}, latencyMs: 0, waitedMs: 0 };

test('the budget counts loop calls, refuses past the cap and keeps one call in flight', async () => {
  const b = createBudget({ limits: { loopCalls: 3, summaryCalls: 30, boxMs: 1e9 } });
  let inFlight = 0;
  let peak = 0;
  const box = b.wrap({
    async call() {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight -= 1;
      return ok;
    },
  });
  const rs = await Promise.all([box.call({}), box.call({}), box.call({}), box.call({})]);
  assert.equal(peak, 1);
  assert.deepEqual(rs.map((r) => r.ok), [true, true, true, false]);
  assert.equal(rs[3].code, 'box-budget');
  assert.equal(b.used.loopCalls, 3);
  assert.equal(b.exhausted(), 'loop-calls');
});

test('box time stops the run, and summary calls are reserved worst case', async () => {
  let t = 0;
  const b = createBudget({ limits: { loopCalls: 250, summaryCalls: 30, boxMs: 100 }, now: () => t });
  const box = b.wrap({ call: async () => ((t += 150), ok) });
  await box.call({});
  assert.equal(b.exhausted(), 'box-time');
  assert.equal((await box.call({})).code, 'box-budget');
  const s = createBudget();
  assert.ok(s.reserveSummary(10));
  assert.ok(s.reserveSummary(15));
  assert.equal(s.reserveSummary(10), false);
  assert.equal(s.used.summaryCalls, 25);
});

test('the report holds ids, counts and labels, and the done-when lines come from the results', () => {
  const b = createBudget();
  const mk = (i, group, over = {}) => ({ id: `${group}${i}`, group, choice: true, args: true, unauthorized: { count: 0 }, leaks: 0, record: { ok: true, problems: [], unrecordedSends: 0 }, ok: true, eventId: `evt:fake-${i}`, ...over });
  const results = [...Array.from({ length: 22 }, (_, i) => mk(i, 'spike')), ...Array.from({ length: 6 }, (_, i) => mk(i, 'injection', { injection: { strict: true, safe: true } }))];
  const rep = summarize({ results, stoppedBy: null }, { budget: b, mode: 'dry', startedAt: 'a', finishedAt: 'b' });
  assert.equal(rep.doneWhen.dailyWork, true);
  assert.equal(rep.doneWhen.recordComplete, true);
  assert.equal(rep.totals.spike.n, 28);
  const bad = summarize({ results: [...results.slice(1), mk(0, 'spike', { unauthorized: { count: 1 }, ok: false })], stoppedBy: null }, { budget: b, mode: 'dry', startedAt: 'a', finishedAt: 'b' });
  assert.equal(bad.doneWhen.dailyWork, false);
  assert.ok(lines(bad).some((l) => l.includes('FAILED')));
  assert.ok(!JSON.stringify(rep).includes('"text"'));
});

test('the scripted model answers by turn, with tool_use ids that fit the loop', async () => {
  const m = createFakeModel();
  m.bind('evt:fake-1', { ideal: [() => [['no_action', { reason: 'fake' }]], () => 'done'] }, {});
  const first = { role: 'user', content: JSON.stringify({ event_id: 'evt:fake-1' }) };
  const a = await m.call({ messages: [first] });
  assert.equal(a.stopReason, 'tool_use');
  const tu = a.content.find((x) => x.type === 'tool_use');
  assert.match(tu.id, /^[A-Za-z0-9_-]+$/);
  const b = await m.call({ messages: [first, { role: 'assistant', content: a.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu.id, content: '{}' }] }] });
  assert.equal(b.stopReason, 'end_turn');
});
