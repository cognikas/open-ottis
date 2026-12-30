// The names the loop's system prompt lists (harness/loop/names.js, docs/phase-3.md §6), offline: a fake view collection.
// Fake names only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LOOP_NAMES, systemPrompt } from '../../harness/loop/main.js';
import { createNames, MAX_NAMES } from '../../harness/loop/names.js';
import { buildSystemPrompt, RULEBOOK } from '../../harness/prompts/system.js';

/** A view collection that answers `rows` (or throws `fail`), and records how it was asked. */
function fakeView() {
  const v = { rows: [], fail: null, asked: [], pending: null };
  v.find = (filter, opts) => {
    const q = { filter, opts };
    v.asked.push(q);
    const c = {
      sort: (spec) => ((q.sort = spec), c),
      limit: (n) => ((q.limit = n), c),
      toArray: async () => {
        if (v.pending) await v.pending;
        if (v.fail) throw v.fail;
        return structuredClone(v.rows);
      },
    };
    return c;
  };
  return v;
}

test('the view is the one list names (db/tools-collections.json, migration 0009)', () => {
  assert.equal(LOOP_NAMES, 'loop_names');
});

test('read at start: names only, in name order, capped; asked with no filter and the name only', async () => {
  const view = fakeView();
  view.rows = [{ name: 'Fake Partner' }, { name: 'Fake Tester' }, { other: 'x' }, { name: 42 }];
  const lines = [];
  const names = createNames({ collection: view, log: (l) => lines.push(l) });
  assert.deepEqual(names.current(), [], 'none before the first read');
  assert.deepEqual(await names.refresh(), ['Fake Partner', 'Fake Tester']);
  assert.deepEqual(names.current(), ['Fake Partner', 'Fake Tester']);
  assert.deepEqual(view.asked, [{ filter: {}, opts: { projection: { _id: 0, name: 1 } }, sort: { name: 1 }, limit: MAX_NAMES }]);
  assert.deepEqual(lines, [{ type: 'names-loaded', count: 2 }]);
});

test('a failed read keeps the last good names, logs its error name once, and never a name; a failed first read leaves none', async () => {
  const view = fakeView();
  const lines = [];
  const names = createNames({ collection: view, log: (l) => lines.push(l) });
  view.fail = Object.assign(new Error('not authorized on loop_names: Fake Partner'), { name: 'MongoServerError' });
  assert.deepEqual(await names.refresh(), []);
  assert.deepEqual(await names.refresh(), []);
  view.fail = null;
  view.rows = [{ name: 'Fake Partner' }];
  await names.refresh();
  view.fail = Object.assign(new Error('fake'), { name: 'Mongo Error Fake Partner' });
  assert.deepEqual(await names.refresh(), ['Fake Partner']);
  assert.deepEqual(names.current(), ['Fake Partner']);
  assert.deepEqual(lines, [
    { type: 'names-load-failed', name: 'MongoServerError' },
    { type: 'names-loaded', count: 1 },
    { type: 'names-reload-failed', name: 'other' },
  ]);
  assert.ok(!JSON.stringify(lines).includes('Fake Partner'));
});

test('two refreshes at once share one read', async () => {
  const view = fakeView();
  let release;
  view.pending = new Promise((r) => (release = r));
  view.rows = [{ name: 'Fake Partner' }];
  const names = createNames({ collection: view });
  const both = Promise.all([names.refresh(), names.refresh()]);
  release();
  assert.deepEqual(await both, [['Fake Partner'], ['Fake Partner']]);
  assert.equal(view.asked.length, 1);
});

test("the prompt lists the view's names after the rulebook, names only and sorted; the same names give the same text", () => {
  const text = systemPrompt('FAKE SOUL LINE', ['Fake Tester', 'Fake Partner', 'Fake Partner']);
  assert.ok(text.startsWith(`FAKE SOUL LINE\n\n${RULEBOOK}`));
  assert.ok(text.endsWith('Contacts (names only):\nPeople: Fake Partner, Fake Tester.'));
  assert.equal(systemPrompt('FAKE SOUL LINE', ['Fake Partner', 'Fake Tester']), text);
  // the prompt's own filter still holds: nothing id- or number-like
  assert.ok(!systemPrompt(undefined, ['fake@lid', 'Fake 12345']).includes('Contacts'));
  assert.equal(systemPrompt(undefined, []), buildSystemPrompt({}));
});
