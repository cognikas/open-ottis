// Panel: every time shown is in the settings' zone (passed in), labelled, and independent of the machine's zone; stored values and /api/v1 stay ISO UTC.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fmtDate, isTimeZone, zoneLabel, fmtTime, localDay, localInputToIso } from '../../panel/lib/ui/format.ts';
import { localDay as proposalsLocalDay } from '../../panel/lib/server/proposals.ts';
import { DbUnavailable } from '../../panel/lib/server/db.ts';
import { createProposal } from '../../panel/lib/server/proposals.ts';
import { panelTimeZone, readTimeZone, zoneOf } from '../../panel/lib/server/time-zone.ts';

const TZ = 'America/Bogota';

describe('fmtTime: time in the zone, labelled', () => {
  test('an instant in UTC is shown at its wall clock in the zone', () => {
    assert.equal(fmtTime('2026-12-09T05:49:00.000Z', TZ), '2026-12-09 00:49 Bogota');
    assert.equal(fmtTime(new Date('2026-12-09T17:05:59.999Z'), TZ), '2026-12-09 12:05 Bogota', 'a Date too; seconds are cut, not rounded');
  });

  test('a time before 05:00 UTC falls on the previous day in the zone', () => {
    assert.equal(fmtTime('2026-12-09T03:15:00Z', TZ), '2026-12-08 22:15 Bogota');
    assert.equal(fmtTime('2026-12-09T04:59:59.999Z', TZ), '2026-12-08 23:59 Bogota');
    assert.equal(fmtTime('2026-12-09T05:00:00Z', TZ), '2026-12-09 00:00 Bogota', 'midnight is 00, never 24');
    assert.equal(fmtTime('2027-01-01T02:00:00Z', TZ), '2026-12-31 21:00 Bogota', 'across a year');
    assert.equal(fmtTime('2027-03-01T01:00:00Z', TZ), '2027-02-28 20:00 Bogota', 'across a month');
  });

  test('no daylight saving: UTC-5 in July as in December', () => {
    assert.equal(fmtTime('2027-07-01T12:00:00Z', TZ), '2027-07-01 07:00 Bogota');
  });

  test('nothing, or not a time: an em dash', () => {
    for (const v of [null, undefined, '', 'not a time']) assert.equal(fmtTime(v, TZ), '—');
    assert.equal(fmtTime(new Date(Number.NaN), TZ), '—');
  });
});

describe('fmtDate and localDay: the local day', () => {
  test('the day an instant falls on in the zone', () => {
    assert.equal(fmtDate('2026-12-09T03:00:00Z', TZ), '2026-12-08');
    assert.equal(fmtDate('2026-12-09T05:00:00Z', TZ), '2026-12-09');
    assert.equal(fmtDate(null, TZ), '—');
    assert.equal(fmtDate('nope', TZ), '—');
    assert.equal(localDay(new Date('2026-12-09T04:59:59.999Z'), TZ), '2026-12-08');
  });

  test('proposal ids and daily caps use the same helper', () => {
    assert.equal(proposalsLocalDay, localDay);
  });
});

describe('localInputToIso: a time typed in the zone, as ISO UTC', () => {
  test('a datetime-local value is read in the zone', () => {
    assert.equal(localInputToIso('2026-12-09T00:49', TZ), '2026-12-09T05:49:00.000Z');
    assert.equal(localInputToIso('2026-12-08T22:15:30', TZ), '2026-12-09T03:15:30.000Z', 'seconds kept; the UTC day is the next one');
    assert.equal(localInputToIso('2026-12-31T23:59', TZ), '2027-01-01T04:59:00.000Z');
  });

  test('round trip with fmtTime', () => {
    for (const local of ['2026-12-09T00:49', '2026-12-08T22:15', '2027-07-01T07:00', '2026-12-31T23:59']) {
      assert.equal(fmtTime(localInputToIso(local, TZ), TZ), `${local.replace('T', ' ')} Bogota`);
    }
  });

  test('not a valid wall-clock time: null', () => {
    for (const v of ['', 'x', '2026-12-09', '2026-12-09 00:49', '2026-12-09T00:49Z', '2026-02-30T10:00', '2026-12-09T24:00', '2026-12-09T10:60', '0050-01-01T00:00']) {
      assert.equal(localInputToIso(v, TZ), null, v);
    }
  });
});

test("the output does not depend on the process's time zone", () => {
  const url = new URL('../../panel/lib/ui/format.ts', import.meta.url).href;
  const script = `import { fmtTime, fmtDate, localInputToIso } from ${JSON.stringify(url)};
console.log(JSON.stringify([fmtTime('2026-12-09T03:15:00Z', 'America/Bogota'), fmtDate('2026-12-09T03:15:00Z', 'America/Bogota'), localInputToIso('2026-12-08T22:15', 'America/Bogota')]));`;
  const expected = ['2026-12-08 22:15 Bogota', '2026-12-08', '2026-12-09T03:15:00.000Z'];
  for (const TZ of ['UTC', 'Asia/Tokyo', 'America/Los_Angeles', 'Pacific/Kiritimati']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ }, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), expected, TZ);
  }
});

describe('the zone itself', () => {
  test('the label is the city part of the name, or UTC; other zones shift the clock', () => {
    assert.equal(zoneLabel('America/Bogota'), 'Bogota');
    assert.equal(zoneLabel('America/Argentina/Buenos_Aires'), 'Buenos Aires');
    assert.equal(zoneLabel('UTC'), 'UTC');
    assert.equal(zoneLabel('Etc/UTC'), 'UTC');
    assert.equal(fmtTime('2026-12-09T05:49:00Z', 'UTC'), '2026-12-09 05:49 UTC');
    assert.equal(fmtTime('2026-12-09T05:49:00Z', 'Asia/Tokyo'), '2026-12-09 14:49 Tokyo');
    assert.equal(localInputToIso('2026-12-09T14:49', 'Asia/Tokyo'), '2026-12-09T05:49:00.000Z');
    assert.equal(isTimeZone('Not/AZone'), false);
    assert.equal(isTimeZone(''), false);
    assert.equal(isTimeZone(5), false);
  });

  test('the panel zone is settings.timezone; UTC when it is missing or not a zone', async () => {
    assert.equal(zoneOf({ timezone: 'America/Bogota' }), 'America/Bogota');
    for (const v of [null, undefined, {}, { timezone: 'Not/AZone' }, { timezone: '' }, { timezone: 7 }]) assert.equal(zoneOf(v), 'UTC');
    const dbWith = (doc) => ({ collection: () => ({ findOne: async () => doc }) });
    assert.equal(await panelTimeZone(dbWith({ _id: 'settings:main', timezone: 'Asia/Tokyo' })), 'Asia/Tokyo');
    assert.equal(await panelTimeZone(dbWith(null)), 'UTC');
    assert.equal(await panelTimeZone({ collection: () => ({ findOne: async () => { throw new Error('fake down'); } }) }), 'UTC');
  });

  test('a failed read: the display falls back to UTC; the stored zone is refused (DbUnavailable)', async () => {
    const down = { collection: () => ({ findOne: async () => { throw new Error('fake down'); } }) };
    await assert.rejects(readTimeZone(down), DbUnavailable);
    assert.equal(await readTimeZone({ collection: () => ({ findOne: async () => ({ timezone: 'Asia/Tokyo' }) }) }), 'Asia/Tokyo');
  });

  test('createProposal fails closed when the zone cannot be read: nothing is counted', async () => {
    const touched = [];
    const down = { collection: (n) => (touched.push(n), { findOne: async () => { throw new Error('fake down'); } }) };
    const who = { kind: 'user', userId: 'u1', role: 'admin' };
    await assert.rejects(createProposal(down, who, { op: 'update', collection: 'rules', docId: 'rule:x', change: {}, reason: 'fake' }, { digestKey: new Uint8Array(32) }), DbUnavailable);
    assert.deepEqual(touched, ['settings']);
  });
});
