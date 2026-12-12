import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_TZ } from '../tools/events-helpers.js';
import { inQuietHours, KIT_TZ, lastLocal, localDate, nextLocal, zoneOfSettings } from '../../scripts/lib/looptest/zone.mjs';

test("the kit's zone is the fake policy's zone", () => {
  assert.equal(KIT_TZ, TEST_TZ);
});

test('local dates, wall-clock times and quiet hours follow the zone given', () => {
  const at = Date.parse('2026-12-09T04:30:00Z');
  assert.equal(localDate(at, 'America/Bogota'), '2026-12-08');
  assert.equal(localDate(at, 'UTC'), '2026-12-09');
  assert.equal(lastLocal(at, '03:00', 'America/Bogota'), Date.parse('2026-12-08T08:00:00Z'));
  assert.equal(nextLocal(at, '08:00', 'America/Bogota'), Date.parse('2026-12-09T13:00:00Z'));
  assert.equal(inQuietHours(at, 'America/Bogota'), true, '23:30 local');
  assert.equal(inQuietHours(at, 'UTC'), true, '04:30');
  assert.equal(inQuietHours(Date.parse('2026-12-09T15:00:00Z'), 'America/Bogota'), false, '10:00 local');
  assert.equal(inQuietHours(Date.parse('2026-12-09T15:00:00Z'), 'Asia/Tokyo'), true, '00:00 in Tokyo');
});

test('the zone of a settings document: its own when valid, else UTC', () => {
  assert.equal(zoneOfSettings({ timezone: 'Asia/Tokyo' }), 'Asia/Tokyo');
  for (const v of [null, {}, { timezone: 'Not/AZone' }]) assert.equal(zoneOfSettings(v), 'UTC');
});
