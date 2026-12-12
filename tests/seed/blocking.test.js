// Blocking warnings and the one decision on --write (writeBlockers). No database: the stored state
// is fake, in memory.
import { describe, test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  BLOCKING_CODES,
  WRITE_BLOCKERS,
  checkPlannedState,
  checkState,
  compareWithStored,
  lockedInDatabase,
  mergeState,
  spotChecks,
  validatePlan,
  writeBlockers,
} from '../../seed/index.js';
import { NOW, blockingCodes, defaults, plan, sources } from './helpers.js';

/** One change to the fake sources per blocking code: each must produce that code. */
const TRIGGERS = {
  'carlos-id-unexpected': (s) => (s.manual.carlos.expectedNumbers = ['+00 000 000 0003', '000000000000003@lid']),
  'dnc-unresolved': (s) => delete s.manual.doNotContact[0].newPerson,
  'filter-duplicate': (s) => s.manual.filters.push({ ...s.manual.filters[0], textMatches: ['fake-other'] }),
  'filter-unresolved': (s) => (s.manual.filters[0].pending = 'and only on weekdays'),
  'manual-dates-missing': (s) => delete s.manual.defaultYear,
  'mode-mismatch': (s) => delete s.config.allowedChats['000000000001@c.us'],
  'monitor-off-unresolved': (s) => (s.manual.monitorGrants = [{ chat: 'Fake Teem', off: true, source: 'x' }]),
  'name-ambiguous': (s) => s.routes.chats.push({ id: '120363000000000003@g.us', ids: ['120363000000000003@g.us'], type: 'group', name: 'Fake Family', routes: [], rules: [] }),
  'noleak-unresolved': (s) => s.manual.chats.push({ chat: 'No Such Chat', noLeak: true, source: 'x' }),
  'person-partly-excluded': (s) => s.routes.chats.find((c) => c.name.startsWith('Fake Friend')).ids.push('000000000000099@lid'),
  'route-number-unmapped': (s) => delete s.manual.routes[0].numbers,
  'session-trust-unknown': (s) => delete s.manual.sessions[1].trust,
  'timezone-assumed': (s) => delete s.manual.settings,
  'valid-until-unreadable': (s) => (s.manual.routes[0].grant.validUntil = 'soon'),
  'wa-id-unpaired': (s) => s.routes.chats.find((c) => c.name === 'Fake Partner').ids.push('000000000009@c.us'),
};

let ok; // writeBlockers input for a clean plan against a database that holds the locked rules only
before(async () => {
  const base = plan();
  const locked = defaults().filter((r) => r.locked);
  const stored = { rules: locked };
  const comparison = compareWithStored(base.docs, stored, { owned: new Set(locked.map((r) => r._id)) });
  ok = {
    warnings: base.warnings,
    validation: validatePlan(base.docs),
    planned: await checkPlannedState(base.docs, defaults(), NOW),
    database: { ok: true },
    comparison,
    merged: await checkState(mergeState(stored, comparison, NOW), NOW),
    locked: lockedInDatabase(stored, defaults()),
    spot: spotChecks(base.docs, defaults(), NOW),
    planFile: { written: true, ignored: true },
  };
});

describe('seed: blocking warnings', () => {
  test('every blocking code has a trigger here', () => {
    assert.deepEqual(Object.keys(TRIGGERS).sort(), [...BLOCKING_CODES].sort());
  });

  for (const [code, change] of Object.entries(TRIGGERS)) {
    test(`${code}: raised as blocking, and it blocks --write`, () => {
      const s = sources();
      change(s);
      const q = plan(s);
      assert.ok(blockingCodes(q.warnings).includes(code), `${code} not raised: ${blockingCodes(q.warnings)}`);
      assert.deepEqual(validatePlan(q.docs), [], 'the plan stays valid; it just may not be written');
      assert.ok(writeBlockers({ ...ok, warnings: q.warnings }).includes('blocking-warnings'));
    });
  }

  test('a manual warning can be marked blocking too', () => {
    const s = sources();
    s.manual.warnings.push({ code: 'fake-open-question', severity: 'blocking', about: 'x', source: 'x' });
    assert.ok(blockingCodes(plan(s).warnings).includes('fake-open-question'));
  });
});

describe('seed: writeBlockers, the decision on --write', () => {
  test('a clean plan against a migrated database may be written', () => {
    assert.deepEqual(writeBlockers(ok), []);
    assert.deepEqual(ok.locked, { expected: defaults().filter((r) => r.locked).length, present: defaults().filter((r) => r.locked).length });
    assert.equal(ok.merged.ok, true);
  });

  const cases = {
    'blocking-warnings': { warnings: [{ code: 'anything', severity: 'blocking', id: null, detail: '' }] },
    'invalid-documents': { validation: [{ collection: 'chats', id: 'chat:x', errors: ['x'] }] },
    'planned-state-invalid': { planned: { ok: false } },
    'database-not-compared': { database: { ok: false, detail: 'x' }, comparison: null },
    'merged-state-invalid': { merged: { ok: false } },
    'locked-rules-missing': { locked: { expected: 6, present: 5 } },
    'spot-checks-failed': { spot: { ok: 1, total: 2 } },
    'plan-file-not-written': { planFile: { written: false, ignored: true } },
    'widening-change': { comparison: { chats: { new: [], changed: [{ doc: { _id: 'chat:x' }, widening: ['monitoring.mode'] }], kept: [], unchanged: [], stale: [], owned: [] } } },
  };
  test('every blocker code has a case here', () => {
    assert.deepEqual(Object.keys(cases).sort(), [...WRITE_BLOCKERS].sort());
  });
  for (const [code, patch] of Object.entries(cases)) {
    test(`${code} blocks --write`, () => {
      assert.ok(writeBlockers({ ...ok, ...patch }).includes(code));
    });
  }

  test('missing inputs block rather than pass', () => {
    const out = writeBlockers({ warnings: [], validation: [] });
    for (const code of ['planned-state-invalid', 'database-not-compared', 'merged-state-invalid', 'locked-rules-missing', 'spot-checks-failed', 'plan-file-not-written']) assert.ok(out.includes(code), code);
  });

  test('a database without the locked rules fails the merged checks and the locked count', async () => {
    const base = plan();
    const comparison = compareWithStored(base.docs, {});
    const merged = await checkState(mergeState({}, comparison, NOW), NOW);
    assert.equal(merged.loader.ok, false);
    const out = writeBlockers({ ...ok, comparison, merged, locked: lockedInDatabase({}, defaults()) });
    assert.ok(out.includes('merged-state-invalid') && out.includes('locked-rules-missing'));
  });
});
