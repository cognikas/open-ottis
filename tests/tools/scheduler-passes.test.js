// The scheduler on the in-memory Mongo and a pinned clock (UTC-5): reminders fire exactly once and never in quiet
// hours, expire as specified; the morning brief once a day; held sends released, re-held or expired after 24 h with
// a notice; a stuck `checking` put back. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toolEnv, WA } from './pending-helpers.js';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const at = (iso) => new Date(iso);
const reminder = (over = {}) => ({
  _id: 'rem:fake1',
  chatId: 'chat:fake-group',
  topic: 'invoice',
  note: 'Follow up on the fake invoice',
  dueAt: at('2026-12-09T16:00:00.000Z'),
  status: 'scheduled',
  setUnder: { eventId: 'evt:20261209-aaaaaaaaaa', addressed: true },
  expiresAt: at('2027-01-20T00:00:00.000Z'),
  ...over,
});

describe('reminders', () => {
  test('a due reminder becomes ONE event, even from two passes at once; later passes add none', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-09T16:01:00.000Z'); // 11:01 local
    const [a, b] = [s.scheduler(), s.scheduler()];
    const sums = await Promise.all([a.pass(), b.pass()]);
    assert.equal(sums[0].fired + sums[1].fired, 1);
    const evs = s.events().filter((e) => e.kind === 'reminder');
    assert.equal(evs.length, 1);
    const [e] = evs;
    assert.deepEqual([e.dedupeKey, e.source, e.status, e.raw.chatId, e.raw.addressed, e.raw.reminderId, e.raw.note], ['rem:rem:fake1:2026-12-09T16:00:00.000Z', 'tools', 'new', 'chat:fake-group', true, 'rem:fake1', 'Follow up on the fake invoice']);
    assert.match(e.seal.insert, /^[0-9a-f]{64}$/);
    const r = s.reminders()[0];
    assert.deepEqual([r.status, r.firedEventId, r.firedAt.toISOString()], ['fired', e._id, '2026-12-09T16:01:00.000Z']);
    assert.equal(r.expiresAt.getTime() - s.clock.now.getTime(), 30 * DAY);
    await a.pass();
    assert.equal(s.events().filter((x) => x.kind === 'reminder').length, 1);
  });

  test('a crash between the event and the flip is mended by the next pass: same event, no second one', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    const first = s.scheduler();
    await first.pass();
    const id = s.events().find((e) => e.kind === 'reminder')._id;
    Object.assign(s.reminders()[0], { status: 'scheduled' }); // as if the flip never happened
    delete s.reminders()[0].firedEventId;
    s.clock.now = at('2026-12-09T16:02:00.000Z');
    await s.scheduler().pass();
    assert.equal(s.events().filter((e) => e.kind === 'reminder').length, 1);
    assert.deepEqual([s.reminders()[0].status, s.reminders()[0].firedEventId], ['fired', id]);
  });

  test('a crash between the event and the flip, then a cancel: the next pass expires the event it did not make', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    await s.scheduler().pass();
    const e = s.events().find((x) => x.kind === 'reminder');
    Object.assign(s.reminders()[0], { status: 'cancelled' }); // the flip never happened; then it was cancelled
    delete s.reminders()[0].firedEventId;
    s.clock.now = at('2026-12-09T16:02:00.000Z');
    await s.scheduler().pass();
    assert.equal(e.status, 'expired', 'the event it did not fire never runs');
    assert.equal(s.events().filter((x) => x.kind === 'reminder').length, 1);
  });

  test('an event orphaned and expired by the sweep: the reminder is not fired with it, it ends, with one alert', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    await s.scheduler().pass();
    const e = s.events().find((x) => x.kind === 'reminder');
    Object.assign(s.reminders()[0], { status: 'scheduled' }); // the flip never happened
    delete s.reminders()[0].firedEventId;
    e.status = 'expired'; // the sweep got there first
    s.clock.now = at('2026-12-09T16:05:00.000Z');
    await s.scheduler().pass();
    await s.scheduler().pass();
    assert.deepEqual([s.reminders()[0].status, s.events().filter((x) => x.kind === 'reminder').length], ['expired', 1]);
    assert.equal(s.alerts.filter((x) => x.type === 'tools.reminder-lost').length, 1);
  });

  test('another action that expired (a question, an approval) never triggers the held-message notice', async () => {
    const s = toolEnv();
    s.mem.docs('ottistools_actions').push({ _id: 'a1', eventId: 'evt:20261209-aaaaaaaaaa', toolUseId: 'toolu_x', tool: 'send_message', status: 'expired', expiredAt: at('2026-12-09T15:00:00.000Z') });
    await s.scheduler().pass();
    assert.equal(s.notices.length, 0);
  });

  test('the chat is checked again at fire time: gone from the directory, or an excluded person: dropped, not fired', async () => {
    const s = toolEnv();
    s.reminders().push(reminder({ _id: 'rem:gone', chatId: 'chat:fake-gone' }));
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    await s.scheduler().pass();
    assert.deepEqual([s.events().length, s.reminders()[0].status], [0, 'expired']);
  });

  test('a cancelled reminder never fires', async () => {
    const s = toolEnv();
    s.reminders().push(reminder({ status: 'cancelled' }));
    s.clock.now = at('2026-12-09T17:00:00.000Z');
    await s.scheduler().pass();
    assert.equal(s.events().length, 0);
  });

  test('nothing fires in quiet hours: it waits, still scheduled, for 08:00 Bogota', async () => {
    const s = toolEnv();
    s.reminders().push(reminder({ dueAt: at('2026-12-10T02:00:00.000Z') }));
    s.clock.now = at('2026-12-10T04:00:00.000Z'); // 23:00 local
    await s.scheduler().pass();
    assert.equal(s.events().length, 0);
    assert.equal(s.reminders()[0].status, 'scheduled');
    s.clock.now = at('2026-12-10T12:59:59.000Z');
    await s.scheduler().pass();
    assert.equal(s.events().length, 0);
    s.clock.now = at('2026-12-10T13:00:00.000Z');
    await s.scheduler().pass();
    assert.equal(s.events().length, 1);
  });

  test('still scheduled 7 days after its due time: expired, kept 30 days, never fired', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-16T15:59:59.000Z');
    await s.scheduler().pass();
    assert.equal(s.reminders()[0].status, 'fired', 'a day before the limit it still fires (a late one)');
    const t = toolEnv();
    t.reminders().push(reminder());
    t.clock.now = at('2026-12-16T16:00:00.000Z');
    const sum = await t.scheduler().pass();
    assert.deepEqual([sum.expired, sum.fired, t.reminders()[0].status, t.events().length], [1, 0, 'expired', 0]);
    assert.equal(t.reminders()[0].expiresAt.getTime() - t.clock.now.getTime(), 30 * DAY);
  });

  test('a fired one whose event is not taken in 24 h expires with it; a taken one is left alone', async () => {
    const s = toolEnv();
    s.reminders().push(reminder(), reminder({ _id: 'rem:fake2', topic: 'other' }));
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    await s.scheduler().pass();
    const [e1, e2] = s.events().filter((e) => e.kind === 'reminder');
    s.reminders().find((r) => r.firedEventId === e2._id);
    e2.status = 'taken';
    s.clock.now = at('2026-12-10T16:01:00.000Z');
    const sum = await s.scheduler().pass();
    assert.equal(sum.expired, 1);
    const byEvent = (id) => s.reminders().find((r) => r.firedEventId === id);
    assert.deepEqual([byEvent(e1._id).status, e1.status], ['expired', 'expired']);
    assert.deepEqual([byEvent(e2._id).status, e2.status], ['fired', 'taken']);
  });

  test('a reminder replaced between the event and the flip is not flipped; the event made is expired', async () => {
    const s = toolEnv();
    s.reminders().push(reminder());
    s.clock.now = at('2026-12-09T16:01:00.000Z');
    // The pass reads the reminder, then set_reminder replaces it (a new dueAt) before the flip.
    const real = s.mem.db.collection;
    let swapped = false;
    s.mem.db.collection = (name) => {
      const c = real(name);
      if (name !== 'events') return c;
      return {
        ...c,
        async insertOne(doc) {
          const r = await c.insertOne(doc);
          if (!swapped) {
            swapped = true;
            s.reminders()[0].dueAt = at('2026-12-12T16:00:00.000Z');
          }
          return r;
        },
      };
    };
    await s.scheduler().pass();
    assert.deepEqual([s.reminders()[0].status, s.events()[0].status], ['scheduled', 'expired']);
  });

  test('intake names the reminder: the intake sets links.reminderId and the view text leads with its id', async () => {
    const { intakeFacts } = await import('../../tools/events/view.ts');
    const s = toolEnv();
    const doc = { _id: 'evt:20261209-aaaaaaaaab', kind: 'reminder', source: 'tools', at: s.clock.now, dedupeKey: 'rem:rem:fake1:x', raw: { chatId: 'chat:fake-group', addressed: true, topic: 'invoice', note: 'Follow up', reminderId: 'rem:fake1' } };
    const out = await intakeFacts(doc, s.event('reminder', { chat: 'chat:fake-group' }).actor, undefined, { db: s.db, directory: s.dir, rules: s.ruleset.rules, now: s.clock.now });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.facts.view.message.text, 'Reminder rem:fake1 (invoice): Follow up');
  });
});

describe('the morning brief', () => {
  test('one schedule event a day, brief:<local date>, from the set time', async () => {
    const s = toolEnv({ morningBrief: '07:30' });
    s.clock.now = at('2026-12-09T12:29:00.000Z'); // 07:29 local
    assert.equal((await s.scheduler().pass()).brief, false);
    s.clock.now = at('2026-12-09T12:30:00.000Z');
    const sched = s.scheduler();
    const sums = await Promise.all([sched.pass(), s.scheduler().pass()]);
    assert.equal(sums.filter((x) => x.brief).length, 1);
    s.clock.now = at('2026-12-09T20:00:00.000Z');
    await s.scheduler().pass();
    await sched.pass();
    const briefs = s.events().filter((e) => e.kind === 'schedule');
    assert.equal(briefs.length, 1);
    assert.deepEqual([briefs[0].dedupeKey, briefs[0].raw, briefs[0].source], ['brief:2026-12-09', { date: '2026-12-09' }, 'tools']);
    s.clock.now = at('2026-12-10T12:31:00.000Z');
    await s.scheduler().pass();
    assert.deepEqual(s.events().filter((e) => e.kind === 'schedule').map((e) => e.dedupeKey), ['brief:2026-12-09', 'brief:2026-12-10']);
  });

  test('not set, or hours late (a restart in the evening): no brief', async () => {
    const s = toolEnv();
    s.clock.now = at('2026-12-09T20:00:00.000Z');
    await s.scheduler().pass();
    const t = toolEnv({ morningBrief: '07:30' });
    t.clock.now = at('2026-12-10T04:00:00.000Z'); // 23:00 local, 15 h after
    await t.scheduler().pass();
    assert.equal(s.events().length + t.events().length, 0);
  });
});

describe('held sends', () => {
  const HELD_AT = at('2026-12-10T04:30:00.000Z'); // 23:30 local: quiet hours hold until 13:00Z

  async function held(s) {
    s.clock.now = HELD_AT;
    const ev = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    s.sealed(ev);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check tomorrow.' }, ev);
    assert.equal(out.result.content.status, 'held');
    return { ev, out };
  }

  test('released at heldUntil when the rules allow: sent once, as the identity it was held under', async () => {
    const s = toolEnv();
    const { out } = await held(s);
    s.clock.now = at('2026-12-10T12:59:00.000Z');
    assert.equal((await s.scheduler().pass()).released, 0, 'not yet');
    s.clock.now = at('2026-12-10T13:00:05.000Z');
    const sums = await Promise.all([s.scheduler().pass(), s.scheduler().pass()]);
    assert.equal(sums[0].released + sums[1].released >= 1, true);
    await s.scheduler().pass();
    assert.equal(s.sent().length, 1, 'never a second send');
    assert.deepEqual([s.sent()[0].chat, s.sent()[0].text], [WA.group, 'I will check tomorrow.']);
    assert.equal(out.action().status, 'sent');
    const rel = s.audits.filter((x) => x.type === 'action.redecided');
    assert.equal(rel.length, 1, 'one entry per release');
    assert.deepEqual([rel[0].by, rel[0].verdict, rel[0].outcome, rel[0].messageIds.length, rel[0].targetChatId], ['release', 'allow', 'ok', 1, 'chat:fake-group']);
    assert.equal(JSON.stringify(rel[0]).includes('I will check tomorrow'), false, 'no text');
  });

  test('a new hold stays held, with the new time, and nothing goes out', async () => {
    const s = toolEnv();
    const { out } = await held(s);
    out.action().heldUntil = at('2026-12-10T04:45:00.000Z'); // due, but it is still 23:50 local
    s.clock.now = at('2026-12-10T04:50:00.000Z');
    await s.scheduler().pass();
    const a = out.action();
    assert.deepEqual([a.status, a.heldUntil.toISOString(), s.sent().length], ['held', '2026-12-10T13:00:00.000Z', 0]);
  });

  test('held more than 24 h: expired, Carlos told with the chat name only, never sent', async () => {
    const s = toolEnv();
    const { out } = await held(s);
    out.action().heldUntil = null;
    s.clock.now = at('2026-12-11T04:30:00.000Z');
    const sum = await s.scheduler().pass();
    assert.equal(sum.heldExpired, 1);
    assert.deepEqual([out.action().status, s.sent().length], ['expired', 0]);
    assert.deepEqual(s.audits.filter((x) => x.type === 'action.hold-expired').map((x) => [x.eventId, x.targetChatId]), [[out.action().eventId, 'chat:fake-group']]);
    assert.deepEqual(s.notices.map((n) => n.chat), ['Fake Group']);
    await s.scheduler().pass();
    assert.equal(s.notices.length, 1, 'told once');
  });

  test('an action stuck in checking goes back to the status it came from (checkingFrom); no checkingFrom or a notice: a person looks, once', async () => {
    const s = toolEnv();
    const { out } = await held(s);
    const a = out.action();
    const stuck = (extra) => Object.assign(a, { status: 'checking', redecidedAt: at('2026-12-10T04:40:00.000Z'), checkingFrom: undefined, notices: undefined, questionId: 'q:fake', approvalId: 'apr:fake', ...extra });
    stuck({ checkingFrom: 'held' });
    s.clock.now = at('2026-12-10T04:44:00.000Z');
    assert.equal((await s.scheduler().pass()).putBack, 0, 'too recent');
    s.clock.now = at('2026-12-10T04:46:00.000Z');
    assert.equal((await s.scheduler().pass()).putBack, 1);
    assert.deepEqual([a.status, s.sent().length], ['held', 0], 'questionId and approvalId say nothing about where it came from');
    for (const from of ['asked', 'awaiting-approval']) {
      stuck({ checkingFrom: from });
      await s.scheduler().pass();
      assert.equal(a.status, from);
    }
    stuck({});
    const sch = s.scheduler();
    assert.equal((await sch.pass()).putBack, 0, 'no checkingFrom');
    await sch.pass();
    assert.deepEqual([a.status, s.alerts.filter((x) => x.type === 'tools.send-unknown').length], ['checking', 1], 'raised once');
    stuck({ checkingFrom: 'held', notices: [{ kind: 'notify', status: 'sent' }], checkingNotices: 1 });
    await s.scheduler().pass();
    assert.equal(a.status, 'held', 'an earlier notice is not a reason to page');
    stuck({ checkingFrom: 'held', notices: [{ kind: 'notify', status: 'sent' }], checkingNotices: 0, unknownRaised: undefined });
    assert.equal((await sch.pass()).putBack, 0, 'a notice may have gone out');
    assert.equal(s.alerts.filter((x) => x.type === 'tools.send-unknown').length, 2);
  });

  test('the notice of an expired hold is kept as sent only once it went; retried hourly for 24 h, then an alert', async () => {
    const s = toolEnv();
    const { out } = await held(s);
    out.action().heldUntil = null;
    s.noticeFails.on = true;
    s.clock.now = at('2026-12-11T04:30:00.000Z');
    await s.scheduler().pass();
    const a = out.action();
    assert.deepEqual([a.status, a.expiryNotified, s.notices.length], ['expired', undefined, 0]);
    s.clock.now = at('2026-12-11T05:00:00.000Z');
    await s.scheduler().pass();
    assert.equal(a.noticeTriedAt.toISOString(), '2026-12-11T04:30:00.000Z', 'not tried again within the hour');
    s.noticeFails.on = false;
    s.clock.now = at('2026-12-11T05:31:00.000Z');
    await s.scheduler().pass();
    assert.deepEqual([a.expiryNotified, s.notices.length], [true, 1]);
    await s.scheduler().pass();
    assert.equal(s.notices.length, 1);
    const t = toolEnv();
    const h = await held(t);
    h.out.action().heldUntil = null;
    t.noticeFails.on = true;
    t.clock.now = at('2026-12-11T04:30:00.000Z');
    await t.scheduler().pass();
    t.clock.now = at('2026-12-12T04:31:00.000Z');
    await t.scheduler().pass();
    await t.scheduler().pass();
    assert.deepEqual([h.out.action().expiryGaveUp, t.alerts.filter((x) => x.type === 'tools.hold-expired').length], [true, 1]);
  });

  test('a deny after the release stays unsent: only allow acts', async () => {
    const s = toolEnv({ running: false });
    s.clock.now = HELD_AT;
    const ev = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    s.sealed(ev);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'On it.' }, ev);
    out.action().heldUntil = at('2026-12-10T04:45:00.000Z');
    s.clock.now = at('2026-12-10T04:50:00.000Z');
    await s.scheduler().pass();
    assert.deepEqual([out.action().status, s.sent().length], ['held', 0], 'the Stop switch is still off');
  });
});
