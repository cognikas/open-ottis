// The plan file renderer and the helpers it leans on: masking, and reading the owner's words, dates
// and validity out of prose. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPlannedState,
  compareWithStored,
  grantFromProse,
  maskText,
  parseManualTime,
  parseProseDate,
  quotedWords,
  renderPlan,
  slugify,
  spotChecks,
  validatePlan,
  validityFromProse,
} from '../../seed/index.js';
import { NOW, defaults, plan, sources } from './helpers.js';

const TZ = 'America/Bogota';

describe('seed: masking', () => {
  test('WhatsApp ids and phones keep only their last 4 digits, with or without "+", grouped or not', () => {
    assert.equal(maskText('id 000000000000123@lid here'), 'id •••••••••••0123@lid here');
    assert.equal(maskText('120363000000000001@g.us'), '••••••••••••••0001@g.us');
    assert.equal(maskText('+00 000 000 0001'), '+•• ••• ••• 0001');
    assert.equal(maskText('call 000 000 0001 now'), 'call ••• ••• 0001 now');
    assert.equal(maskText('call 000-000-0001.'), 'call •••-•••-0001.');
    assert.equal(maskText('call 00 000 000 001'), 'call •• ••• ••0 001');
    assert.equal(maskText('call 00000000001'), 'call •••••••0001');
    assert.equal(maskText('pattern @0000000000123\\b'), 'pattern @•••••••••0123\\b');
  });

  test('dates, times, ids, counts and hashes stay as they are', () => {
    for (const s of [
      'grant:20261204-x at 2026-12-04T05:00:00.000Z, +1234',
      'relay:20261204-001 and grant:20261204-fake-team-monitor-a1b2c3',
      'on 2026-12-04 23:08 Bogota, 04/12 23:08',
      '| chats | 26 | 26 | 0 | 0 |',
      'chats 41 41 0 0 0 6',
      'sha256 `9f86d081884c7d65…` version `a3f5e0011223344b`',
      'spot checks 82 of 82; 1.2.3',
    ]) assert.equal(maskText(s), s);
    assert.equal(maskText('2026-12-04 000 000 0001'), '2026-12-04 ••• ••• 0001', 'a number after a date is still masked');
  });
});

describe('seed: reading prose', () => {
  test('quotedWords: outer quotes only, nested quotes kept, quote marks inside words ignored', () => {
    assert.deepEqual(quotedWords('by Carlos ("yes go"); every message'), ['yes go']);
    assert.deepEqual(quotedWords('Carlos in session: "follow this group "Fake Team" and allow it to reach x").'), ['follow this group "Fake Team" and allow it to reach x']);
    assert.deepEqual(quotedWords('("monitor "Fake Group"").'), ['monitor "Fake Group"']);
    assert.deepEqual(quotedWords('(WhatsApp 10:05 "fake one... (if fine) too"; confirmed in session "fake two")'), ['fake one... (if fine) too', 'fake two']);
    assert.deepEqual(quotedWords('no quotes at all'), []);
  });

  test('parseProseDate: the keyed date wins, the year comes from the argument, times are local', () => {
    const d = parseProseDate('(fake role, runs an exercise 4/11 15:00). Whitelisted on Ottis 4/11 ~11:55 Bogota by Carlos', 2026, TZ);
    assert.deepEqual(d, { at: '2026-11-04T16:55:00.000Z', hasTime: true });
    assert.equal(parseProseDate('Carlos 31/12', 2026, TZ).at, '2026-12-31T05:00:00.000Z', 'never shifted by the run time');
    assert.equal(parseProseDate('Carlos 31/12/2025', 2026, TZ).at, '2025-12-31T05:00:00.000Z', 'a written year wins');
    assert.equal(parseProseDate('until 9/12; Carlos 5/12', 2026, TZ).at, '2026-12-05T05:00:00.000Z', 'an until-date is not the grant date');
    assert.equal(parseProseDate('fake-69 and X5Pro', 2026, TZ), null);
    assert.equal(parseProseDate('Carlos 31/13', 2026, TZ), null);
  });

  test('validityFromProse: until a date, unreadable, explicitly permanent, or silent', () => {
    assert.deepEqual(validityFromProse('Carlos 4/12, until 20/12', 2026, TZ), { until: '2026-12-20T05:00:00.000Z', unreadable: false, permanent: false });
    assert.deepEqual(validityFromProse('ok hasta el 20/12 18:00', 2026, TZ), { until: '2026-12-20T23:00:00.000Z', unreadable: false, permanent: false });
    assert.equal(validityFromProse('until he says stop', 2026, TZ).unreadable, true);
    assert.equal(validityFromProse('temporary, for the trip', 2026, TZ).unreadable, true);
    assert.equal(validityFromProse('Carlos 19/11 (permanent)', 2026, TZ).permanent, true);
    assert.deepEqual(validityFromProse('Carlos 19/11', 2026, TZ), { until: null, unreadable: false, permanent: false });
  });

  test('grantFromProse: quotes after the marker only; the channel and the validity from the prose', () => {
    const g = grantFromProse('Friend (nickname "Fifi"). Whitelisted on Ottis 26/11 ~14:35 Bogota by Carlos in session ("add the friend")', 2026, TZ);
    assert.deepEqual(g, { at: '2026-11-26T19:35:00.000Z', hasTime: true, words: ['add the friend'], channel: 'session', until: null, unreadable: false, permanent: false });
    assert.equal(grantFromProse('Carlos 4/12 (WhatsApp)', 2026, TZ).channel, 'whatsapp');
    assert.equal(grantFromProse('Carlos 4/12', 2026, TZ).channel, null);
  });

  test('parseManualTime and slugify', () => {
    assert.equal(parseManualTime('2026-11-19 07:48', TZ), '2026-11-19T12:48:00.000Z');
    assert.equal(parseManualTime('2026-11-09', TZ), '2026-11-09T05:00:00.000Z');
    assert.equal(parseManualTime('2026-11-04T17:13:00Z', TZ), '2026-11-04T17:13:00.000Z');
    assert.equal(parseManualTime('4/11', TZ), null);
    assert.equal(slugify('Fábrica Ñandú & Co. 🐙'), 'fabrica-nandu-co');
    assert.equal(slugify('🐙🦊'), '');
  });
});

describe('seed: the plan file', () => {
  const p = plan();

  test('renders every section, masks every number and never names an excluded person', async () => {
    const checks = await checkPlannedState(p.docs, defaults(), NOW);
    const text = renderPlan({
      now: NOW,
      sources: [{ label: 'config.json', sha: 'a'.repeat(64) }],
      database: { ok: true, detail: 'a fake database' },
      comparison: compareWithStored(p.docs, {}, { owned: new Set() }),
      plan: p,
      validation: validatePlan(p.docs),
      checks,
      merged: checks,
      locked: { expected: 6, present: 6 },
      spot: spotChecks(p.docs, defaults(), NOW),
      defaults: defaults(),
      blockers: [],
    });
    for (const h of ['## Write', '## Summary', '## Blocking warnings (0)', '## Checks', '## Warnings', '## Permanent grants', '## Fields the seed owns', '## Decide spot checks', '## chats', '## grants', '## relays']) {
      assert.ok(text.includes(h), h);
    }
    assert.match(text, /`--write` may run/);
    assert.match(text, /Permanent grants \(validUntil null\): 10 of 10 \(2 confirmed by the sources, 8 assumed\)/);
    assert.match(text, /\| grants \| \(insert-only: none\) \| status, revokedAt \|/);
    assert.ok(text.includes('Fake Partner (main)'), 'names are allowed in the local file');
    assert.ok(text.includes('`chat:fake-family`'));
    assert.doesNotMatch(text, /[0-9]{5,}@(?:c\.us|g\.us|lid)/, 'no unmasked WhatsApp id');
    assert.doesNotMatch(text, /\+00 000 000 [0-9]{4}/, 'no unmasked phone');
    assert.ok(text.includes('•0001@lid'));
    for (const s of ['Secret Excluded Name', 'Other Hidden Person', 'asked not to be monitored']) assert.ok(!text.includes(s), s);
    assert.match(text, /Same as `rules\/defaults` \(\d+\)/);
    assert.match(text, /\| wake: an excluded person writes \| `person:excluded-1` \|/);
  });

  test('blocking warnings and blockers are listed first; without a database every document is new', async () => {
    const s = sources();
    delete s.manual.routes[0].numbers;
    const q = plan(s);
    const text = renderPlan({
      now: NOW,
      sources: [],
      database: { ok: false, detail: 'not reachable' },
      comparison: null,
      plan: q,
      validation: [],
      checks: await checkPlannedState(q.docs, defaults(), NOW),
      merged: null,
      locked: null,
      spot: null,
      defaults: defaults(),
      blockers: ['blocking-warnings', 'database-not-compared'],
    });
    assert.match(text, /`--write` refuses until these are cleared: `blocking-warnings`, `database-not-compared`/);
    assert.match(text, /## Blocking warnings \(1\)[\s\S]*\| route-number-unmapped \|/);
    assert.match(text, /Not compared: not reachable/);
    assert.match(text, /\| chats \| 8 \| 8 \| 0 \| 0 \| 0 \| 0 \| 0 \|/);
    assert.match(text, /Merged state \(the database after the writes\): not run/);
  });

  test('a write refused inside the transaction is recorded as such, not as allowed', async () => {
    const q = plan();
    const text = renderPlan({
      now: NOW,
      refused: 'database-changed',
      sources: [],
      database: { ok: false, detail: 'not reachable' },
      comparison: null,
      plan: q,
      validation: [],
      checks: await checkPlannedState(q.docs, defaults(), NOW),
      merged: null,
      locked: null,
      spot: null,
      defaults: defaults(),
      blockers: [],
    });
    assert.match(text, /^# Ottis seed plan \(write refused\)/);
    assert.match(text, /`--write` was refused inside the transaction \(database-changed\): nothing was written/);
    assert.doesNotMatch(text, /`--write` may run/);
  });
});
