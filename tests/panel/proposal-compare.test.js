// The approver's comparison (panel/lib/server/proposal-compare.ts): masked values look alike, so
// the change is compared on the full values on the server and only markers and masked values
// leave it. Fake numbers only (zero-padded, as tests/fixtures).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { baselineOf, changeRows, compareField, HIDDEN_VALUE, maskUnder, NOT_SHOWN_VALUE } from '../../panel/lib/server/proposal-compare.ts';

// Two WhatsApp ids and two numbers whose masks are the same (same last 3 digits).
const WA_A = '000000000000123@c.us';
const WA_B = '00000000000123@c.us';
const PHONE_A = '+00 000 000 0123';
const PHONE_B = '+00 000 0000 123';

describe('proposals: the comparison an approver sees', () => {
  test('the fakes are a real look-alike pair: same masks, different values', () => {
    assert.equal(maskUnder('waIds', [WA_A])[0], maskUnder('waIds', [WA_B])[0]);
    assert.equal(maskUnder('phones', [PHONE_A])[0], maskUnder('phones', [PHONE_B])[0]);
    assert.notEqual(WA_A, WA_B);
  });

  test('a swapped WhatsApp id is marked removed and added, and flagged as differing behind the mask', () => {
    const r = compareField('waIds', [WA_A, '000000000000777@c.us'], [WA_B, '000000000000777@c.us']);
    assert.deepEqual(
      r.items.map((i) => i.mark),
      ['removed', 'kept', 'added'],
    );
    // Only masked values leave the server.
    for (const i of r.items) assert.match(String(i.value), /^•••[0-9]{3}@c\.us$/);
    assert.deepEqual(r.maskedDiffers, ['waIds[0]']);
  });

  test('a phone swapped for a look-alike, and a nested one (settings.ottis.phone)', () => {
    assert.deepEqual(compareField('phones', [PHONE_A], [PHONE_B]).maskedDiffers, ['phones[0]']);
    const nested = compareField('ottis', { sessionId: 'session:ottis', phone: PHONE_A }, { sessionId: 'session:ottis', phone: PHONE_B });
    assert.equal(nested.items, null);
    assert.deepEqual(nested.maskedDiffers, ['ottis.phone']);
  });

  test('a number inside free text (guidance) swapped for a look-alike is flagged too', () => {
    const r = compareField('guidance', [`Never message ${PHONE_A}.`], [`Never message ${PHONE_B}.`]);
    assert.deepEqual(r.maskedDiffers, ['guidance[0]']);
    assert.deepEqual(
      r.items.map((i) => i.mark),
      ['removed', 'added'],
    );
  });

  test('a visible change is not flagged as masked; an unchanged list is all kept; a create has no markers', () => {
    assert.deepEqual(compareField('name', 'Fake one', 'Fake two'), { items: null, maskedDiffers: [] });
    assert.deepEqual(compareField('waIds', [WA_A], ['000000000000456@c.us']).maskedDiffers, []);
    assert.deepEqual(
      compareField('waIds', [WA_A], [WA_A]).items.map((i) => i.mark),
      ['kept'],
    );
    assert.deepEqual(compareField('waIds', undefined, [WA_A]), { items: null, maskedDiffers: [] });
  });

  test('rows: masked values with the markers; hidden documents get no markers; a relay’s content is never shown', () => {
    const current = { _id: 'person:fake-friend', waIds: [WA_A], phones: [PHONE_A], name: 'Fake' };
    const rows = changeRows({ op: 'update', change: { set: { waIds: [WA_B], name: 'Fake two' }, unset: ['phones'] } }, current, { widening: ['waIds'], prompt: [], hide: false, neverShown: () => false });
    const wa = rows.find((r) => r.field === 'waIds');
    assert.equal(wa.widening, true);
    assert.deepEqual(wa.maskedDiffers, ['waIds[0]']);
    assert.deepEqual(wa.now, wa.proposed, 'the masks alone would show no change');
    assert.ok(!JSON.stringify(rows).includes(WA_A) && !JSON.stringify(rows).includes(WA_B), 'no full value leaves');
    assert.equal(rows.find((r) => r.field === 'phones').removed, true);

    const hidden = changeRows({ op: 'update', change: { set: { waIds: [WA_B], excluded: false } } }, current, { widening: [], prompt: [], hide: true, neverShown: () => false });
    assert.equal(hidden[0].proposed, HIDDEN_VALUE);
    assert.deepEqual(hidden[0].maskedDiffers, []);
    assert.equal(hidden[1].proposed, false);

    const relay = changeRows({ op: 'update', change: { set: { status: 'closed', text: 'fake secret' } } }, { status: 'open', text: 'fake stored text' }, { widening: [], prompt: [], hide: false, neverShown: (f) => f === 'text' });
    const text = relay.find((r) => r.field === 'text');
    assert.equal(text.now, NOT_SHOWN_VALUE);
    assert.equal(text.proposed, NOT_SHOWN_VALUE);
    assert.ok(!JSON.stringify(relay).includes('fake stored text'));
  });

  test('rows: a field that reaches a prompt is marked', () => {
    const rows = changeRows({ op: 'update', change: { set: { guidance: ['Fake new rule.'] } } }, { guidance: [] }, { widening: [], prompt: ['guidance'], hide: false, neverShown: () => false });
    assert.equal(rows[0].prompt, true);
  });

  test('the baseline: the live document while open; once decided, the recorded values, or "not recorded"', () => {
    const live = { priority: 905 };
    const before = { priority: 900 };
    assert.deepEqual(baselineOf({ op: 'update', before }, true, live), { values: live, column: 'Now', recorded: true });
    assert.deepEqual(baselineOf({ op: 'update', before }, false, live), { values: before, column: 'Before', recorded: true });
    assert.deepEqual(baselineOf({ op: 'update' }, false, live), { values: null, column: 'Before', recorded: false });
    assert.deepEqual(baselineOf({ op: 'update', before: {} }, false, live), { values: {}, column: 'Before', recorded: true });
    assert.equal(baselineOf({ op: 'create' }, false, live).recorded, true);
  });

  test('a decided proposal: its old values from before (masked, with markers); absent and not recorded read apart', () => {
    const p = { op: 'update', change: { set: { priority: 905, waIds: [WA_B], description: 'fake new' }, unset: ['guidance'] } };
    const opts = { widening: [], prompt: [], hide: false, neverShown: () => false };
    // The live document already holds the applied change: compared with it, nothing would show.
    const rows = changeRows(p, { priority: 900, waIds: [WA_A], guidance: ['Fake old.'] }, opts);
    const by = (rs, f) => rs.find((r) => r.field === f);
    assert.equal(by(rows, 'priority').now, 900);
    assert.equal(by(rows, 'priority').nowRecorded, true);
    assert.deepEqual(by(rows, 'waIds').maskedDiffers, ['waIds[0]']);
    assert.deepEqual(
      by(rows, 'waIds').items.map((i) => i.mark),
      ['removed', 'added'],
    );
    assert.match(by(rows, 'waIds').now[0], /^\u2022\u2022\u2022123@c\.us$/);
    assert.equal(by(rows, 'description').now, undefined, 'was absent');
    assert.deepEqual(by(rows, 'guidance').now, ['Fake old.']);
    // Made before the old values were recorded: not "absent", and no markers.
    const old = changeRows(p, null, { ...opts, recorded: false });
    for (const r of old) {
      assert.equal(r.nowRecorded, false);
      assert.equal(r.now, undefined);
      assert.equal(r.items, null);
      assert.deepEqual(r.maskedDiffers, []);
    }
    // An excluded person's recorded values are hidden like the live ones.
    const hidden = changeRows({ op: 'update', change: { set: { waIds: [WA_B], excluded: false } } }, { waIds: [WA_A], excluded: true }, { ...opts, hide: true });
    assert.equal(hidden[0].now, HIDDEN_VALUE);
    assert.equal(hidden[1].now, true);
    assert.ok(!JSON.stringify(hidden).includes('123@'));
  });

  test('a never-shown field reads "(not shown)" even with no value, never "(absent)"', () => {
    const rows = changeRows({ op: 'update', change: { unset: ['summary'] } }, {}, { widening: [], prompt: [], hide: false, neverShown: (f) => f === 'summary' });
    assert.equal(rows[0].now, NOT_SHOWN_VALUE);
  });
});
