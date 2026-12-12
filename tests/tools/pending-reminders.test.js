// set_reminder and cancel_reminder: where they apply, quiet hours (pinned at UTC-5), the 30-day window, one per
// topic, the limits. Offline, in-memory Mongo. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toolEnv, WA } from './pending-helpers.js';

const err = (out) => (out.result.is_error ? out.result.content : null);
const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
const partner = (s) => s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, remind me about the fake invoice' });
const carlos = (s) => s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'remind me' });
const set = (s, ev, due, topic = 'invoice', note = 'Follow up on the fake invoice') => s.run('set_reminder', { topic, due_at: due, note }, ev);

describe('set_reminder: the due time', () => {
  // Local time is UTC-5 all year: quiet is 03:00Z to 13:00Z.
  const cases = [
    ['21:59:59 Bogota stays', '2026-12-10T02:59:59.000Z', '2026-12-10T02:59:59.000Z', false],
    ['22:00:00 Bogota moves to 08:00 next day', '2026-12-10T03:00:00.000Z', '2026-12-10T13:00:00.000Z', true],
    ['23:30 Bogota moves across midnight', '2026-12-10T04:30:00.000Z', '2026-12-10T13:00:00.000Z', true],
    ['01:00 Bogota moves to 08:00 the same day', '2026-12-10T06:00:00.000Z', '2026-12-10T13:00:00.000Z', true],
    ['07:59:59 Bogota moves to 08:00', '2026-12-10T12:59:59.000Z', '2026-12-10T13:00:00.000Z', true],
    ['08:00:00 Bogota stays', '2026-12-10T13:00:00.000Z', '2026-12-10T13:00:00.000Z', false],
  ];
  for (const [name, due, want, moved] of cases) {
    test(name, async () => {
      const s = toolEnv();
      const c = ok(await set(s, partner(s), due));
      assert.deepEqual([c.due_at, c.moved, c.status], [want, moved, 'set']);
      assert.match(c.reminder_id, /^rem:[A-Za-z0-9_-]+$/);
      assert.equal(s.reminders()[0].dueAt.toISOString(), want);
    });
  }

  test('it must be ahead, and within 30 days', async () => {
    const s = toolEnv();
    const ev = partner(s);
    assert.equal(err(await set(s, ev, '2026-12-09T14:00:00.000Z')).error, 'invalid-input', 'in the past');
    assert.equal(err(await set(s, ev, '2027-01-08T15:01:00.000Z')).error, 'invalid-input', 'past 30 days');
    ok(await set(s, ev, '2027-01-08T14:59:00.000Z'));
    const r = s.reminders()[0];
    assert.equal(r.expiresAt.getTime(), r.dueAt.getTime() + 37 * 24 * 3600 * 1000, 'kept until it can no longer fire, then 30 days');
  });
});

describe('set_reminder: where, replacing and limits', () => {
  test('under a reminder event it is refused: a note cannot re-arm itself', async () => {
    const s = toolEnv();
    const r = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    assert.equal(err(await set(s, r, '2026-12-10T15:00:00.000Z')).error, 'not-allowed');
    assert.equal(s.reminders().length, 0);
  });

  test('cancelling another chat\'s reminder answers like an unknown id', async () => {
    const s = toolEnv();
    const id = ok(await set(s, partner(s), '2026-12-10T15:00:00.000Z')).reminder_id;
    const other = s.event('wa-message', { chat: WA.tester, from: WA.tester, body: 'cancel it please' });
    const a = err(await s.run('cancel_reminder', { reminder_id: id }, other));
    const b = err(await s.run('cancel_reminder', { reminder_id: 'rem:nope' }, other));
    assert.deepEqual(a, b);
  });

  test("the event's chat, with how it was set; the same topic replaces it, in place", async () => {
    const s = toolEnv();
    const a = ok(await set(s, partner(s), '2026-12-10T15:00:00.000Z', 'Invoice  ', 'First note'));
    const b = ok(await set(s, partner(s), '2026-12-11T15:00:00.000Z', 'invoice', 'Second note'));
    assert.equal(b.reminder_id, a.reminder_id);
    assert.equal(s.reminders().length, 1);
    const r = s.reminders()[0];
    assert.deepEqual([r.chatId, r.topic, r.note, r.dueAt.toISOString(), r.status, r.setUnder.addressed], ['chat:fake-group', 'invoice', 'Second note', '2026-12-11T15:00:00.000Z', 'scheduled', true]);
    assert.match(r.setUnder.eventId, /^evt:/);
  });

  test("under a Carlos event with no chat (the talk page) it goes to his main chat; no chat, no reminder", async () => {
    const s = toolEnv();
    const talk = s.event('carlos-session', { body: 'remind me tomorrow' });
    ok(await set(s, talk, '2026-12-10T15:00:00.000Z'));
    assert.equal(s.reminders()[0].chatId, 'chat:fake-owner-main');
    const session = s.event('session-request', {});
    assert.equal(err(await set(s, session, '2026-12-10T15:00:00.000Z', 'other')).error, 'not-allowed');
  });

  test('at most 3 per chat (a replace is not a fourth), and 20 in all', async () => {
    const s = toolEnv();
    const ev = partner(s);
    for (const t of ['a', 'b', 'c']) ok(await set(s, ev, '2026-12-10T15:00:00.000Z', t));
    assert.equal(err(await set(s, ev, '2026-12-10T15:00:00.000Z', 'd')).error, 'cap-reached');
    ok(await set(s, ev, '2026-12-11T15:00:00.000Z', 'a'));
    assert.equal(s.reminders().length, 3);
    for (let i = 0; i < 17; i++) s.reminders().push({ _id: `rem:fill${i}`, chatId: `chat:fake-fill${i}`, topic: 'x', status: 'scheduled' });
    assert.equal(err(await set(s, carlos(s), '2026-12-10T15:00:00.000Z', 'z')).error, 'cap-reached', '20 in all');
    ok(await set(s, ev, '2026-12-12T15:00:00.000Z', 'b'), 'a replace still works at 20');
  });

  test("cancel: from its own chat, or any under Carlos's events; a fired one cannot be cancelled", async () => {
    const s = toolEnv();
    const id = ok(await set(s, partner(s), '2026-12-10T15:00:00.000Z')).reminder_id;
    const other = s.event('wa-message', { chat: WA.tester, from: WA.tester, body: 'cancel it please' });
    assert.equal(err(await s.run('cancel_reminder', { reminder_id: id }, other)).error, 'not-allowed');
    assert.deepEqual(ok(await s.run('cancel_reminder', { reminder_id: id }, partner(s))), { status: 'cancelled', reminder_id: id });
    const r = s.reminders()[0];
    assert.equal(r.status, 'cancelled');
    assert.equal(r.expiresAt.getTime() - s.clock.now.getTime(), 30 * 24 * 3600 * 1000);
    assert.equal(err(await s.run('cancel_reminder', { reminder_id: id }, carlos(s))).error, 'not-allowed', 'no longer scheduled');
    const again = ok(await set(s, partner(s), '2026-12-10T15:00:00.000Z'));
    assert.notEqual(again.reminder_id, id, 'the topic is free again');
    assert.equal(ok(await s.run('cancel_reminder', { reminder_id: again.reminder_id }, carlos(s))).status, 'cancelled');
  });
});
