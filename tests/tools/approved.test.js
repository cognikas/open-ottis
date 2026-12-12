// The pickup of panel approvals by the scheduler: an approval from the owner user in the last 15 minutes is
// decided again as the owner's session and run once; the Stop switch keeps it approved; the sweep and the
// model's view of outcomes. In-memory Mongo, the OpenWA fake, fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { approveApproval, rejectApproval } from '../../panel/lib/server/approvals.ts';
import { intakeSeal } from '../../tools/events/seal.ts';
import { runApproved } from '../../tools/handlers/approved.ts';
import { APPROVAL_FRESH_MS } from '../../tools/handlers/send.ts';
import { createScheduler } from '../../tools/scheduler.ts';
import { approve, askEnv, MIN, ok, partnerEvent, WA } from './ask-helpers.js';

const SEAL_KEY = Buffer.alloc(32, 9);

/** An owner approval for a send to a chat outside the directory (send.carlos-wa-new-recipient). */
async function approval(s, toolUseId = 'toolu_appr', text = 'The fake menu is ready.') {
  const ref = 'ref:abcdefabcdef';
  const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu in that other group', seenChats: [{ ref, waId: WA.offList }] });
  assert.equal(ok(await s.call('send_message', { chat_id: ref, text }, ev, { toolUseId })).status, 'awaiting_approval');
  return { ev, toolUseId, p: s.approvals().find((x) => x.toolUseId === toolUseId) };
}

/** The pickup on the ask harness; `eventOf` gives back the stored test events (the scheduler's checks their seal). */
function pickup(s, events, over = {}) {
  const audits = [];
  const deps = {
    send: { ...s.deps, onAsk: s.hook },
    audit: async (e) => void audits.push(e),
    eventOf: async (_db, id) => {
      const ev = events.find((x) => x.id === id);
      return ev ? { id, doc: ev.doc, actor: ev.actor, claim: null } : null;
    },
    clock: () => s.clock.now,
    failures: new Map(),
    ...over,
  };
  return { audits, deps, run: () => runApproved(deps, s.db, s.policy, s.clock.now) };
}

const toOffList = (s) => s.sent().filter((x) => x.chat === WA.offList).length;

describe('the pickup of approved approvals', () => {
  test('approved by the Carlos user: run once as his session, executed, audited by approval; a second pass does nothing', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    const k = pickup(s, [ev]);
    assert.equal(await k.run(), 0, 'pending: not run');
    approve(s, p);
    assert.equal(await k.run(), 1);
    assert.deepEqual([p.status, s.actionOf(ev.id, toolUseId).status, toOffList(s)], ['executed', 'sent', 1]);
    assert.deepEqual(
      k.audits.map((e) => [e.type, e.by, e.refId, e.eventId, e.toolUseId, e.actor?.trust, e.outcome]),
      [['action.redecided', 'approval', p._id, ev.id, toolUseId, 'carlos-session', 'ok']],
    );
    assert.equal(await k.run(), 0);
    assert.equal(toOffList(s), 1, 'never twice');
  });

  test('under the Stop switch: not used, it stays approved and its action waiting; it runs once Ottis does', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    const k = pickup(s, [ev]);
    approve(s, p);
    s.mem.docs('ottistools_state')[0].running = false;
    assert.equal(await k.run(), 0);
    assert.deepEqual([p.status, s.actionOf(ev.id, toolUseId).status, toOffList(s), k.audits.length], ['approved', 'awaiting-approval', 0, 0]);
    s.mem.docs('ottistools_state')[0].running = true;
    assert.equal(await k.run(), 1);
    assert.equal(toOffList(s), 1);
  });

  test('not by the Carlos user, too old, ahead, rejected, or with no Carlos user: never run', async () => {
    const cases = [
      ['another user', () => ({ approvedBy: new ObjectId().toHexString() })],
      ['16 minutes ago', (s) => ({ approvedAt: new Date(s.clock.now.getTime() - APPROVAL_FRESH_MS - MIN) })],
      ['ahead', (s) => ({ approvedAt: new Date(s.clock.now.getTime() + 10 * MIN) })],
      ['rejected', () => ({ status: 'rejected' })],
      ['two marked users', (s) => (s.mem.docs('betterauth_user').push({ _id: new ObjectId(), role: 'superadmin', twoFactorEnabled: true, banned: false, ottisCarlos: true }), {})],
    ];
    for (const [why, over] of cases) {
      const s = askEnv();
      const { ev, p } = await approval(s);
      const k = pickup(s, [ev]);
      approve(s, p, over(s));
      assert.equal(await k.run(), 0, why);
      assert.deepEqual([toOffList(s), k.audits.length], [0, 0], why);
    }
  });

  test("the approval's own fields are never trusted: the action is found by its approvalId; a foreign actionId fails the claim", async () => {
    const s = askEnv();
    const a = await approval(s, 'toolu_a');
    const b = await approval(s, 'toolu_b', 'The fake dessert menu is ready too.');
    const k = pickup(s, [a.ev, b.ev]);
    // The panel rewrote A's pointers to B's action: A still runs A's own action, B stays as it is.
    approve(s, a.p, { eventId: b.ev.id, toolUseId: 'toolu_b' });
    assert.equal(await k.run(), 1);
    assert.deepEqual([s.actionOf(a.ev.id, 'toolu_a').status, s.actionOf(b.ev.id, 'toolu_b').status], ['sent', 'awaiting-approval']);
    // B approved with A's actionId: redecide's claim names B's own action, so nothing runs.
    approve(s, b.p, { actionId: s.actionOf(a.ev.id, 'toolu_a')._id.toHexString() });
    assert.equal(await k.run(), 0);
    assert.deepEqual([b.p.status, s.actionOf(b.ev.id, 'toolu_b').status, toOffList(s)], ['approved', 'awaiting-approval', 1]);
  });

  test('two pickups at once: one send', async () => {
    const s = askEnv();
    const { ev, p } = await approval(s);
    approve(s, p);
    const [x, y] = [pickup(s, [ev]), pickup(s, [ev])];
    const runs = await Promise.all([x.run(), y.run()]);
    assert.equal(runs[0] + runs[1], 1);
    assert.equal(toOffList(s), 1);
  });

  test("an event that cannot be known (gone or unsealed) is not run; it expires with its 24 h", async () => {
    const s = askEnv();
    const { p } = await approval(s);
    approve(s, p);
    assert.equal(await pickup(s, []).run(), 0);
    assert.equal(p.status, 'approved');
  });
});

describe('from the panel to the pickup', () => {
  test("the panel's approve (its code check passed) is what the pickup runs, once; its reject never runs", async () => {
    const s = askEnv();
    const carlos = { userId: s.carlosUser.toHexString(), role: 'superadmin' };
    const clock = () => s.clock.now;
    const a = await approval(s);
    const b = await approval(s, 'toolu_appr_2', 'The fake dessert menu is ready too.');
    const k = pickup(s, [a.ev, b.ev]);
    assert.equal(await approveApproval(s.db, carlos, a.p._id, async () => 'invalid', clock), 'code-invalid');
    assert.equal(a.p.status, 'pending', 'a wrong code writes nothing');
    assert.equal(await approveApproval(s.db, carlos, a.p._id, async () => 'ok', clock), 'approved');
    assert.equal(await rejectApproval(s.db, carlos, b.p._id, clock), 'rejected');
    assert.equal(await k.run(), 1);
    assert.deepEqual([a.p.status, s.actionOf(a.ev.id, a.toolUseId).status, b.p.status, toOffList(s)], ['executed', 'sent', 'rejected', 1]);
    assert.equal(await approveApproval(s.db, carlos, a.p._id, async () => 'ok', clock), 'not-open', 'used: never approved again');
    assert.equal(await k.run(), 0);
    assert.equal(toOffList(s), 1);
  });
});

describe('through the scheduler', () => {
  function scheduler(s) {
    s.mem.db.databaseName = 'ottis_test'; // injected events stand only in the test database
    const audits = [];
    const sched = createScheduler({
      db: () => s.db,
      policy: { state: () => ({ ok: true, snapshot: s.policy }) },
      audit: async (e) => void audits.push(e),
      raise: async () => true,
      sealKey: () => SEAL_KEY,
      send: { ...s.deps, onAsk: s.hook },
      notifyExpired: async () => undefined,
      now: () => s.clock.now,
    });
    return { sched, audits };
  }
  const seal = (s, ev) => {
    const stored = s.mem.docs('events').find((e) => e._id === ev.id);
    stored.seal = { intake: intakeSeal(SEAL_KEY, stored) };
  };

  test('a pass runs a fresh approval whose event is sealed, once; an unsealed one is left', async () => {
    const s = askEnv();
    const { ev, p } = await approval(s);
    approve(s, p);
    const { sched, audits } = scheduler(s);
    assert.equal((await sched.pass()).approved, 0, 'unsealed: not known');
    seal(s, ev);
    assert.equal((await sched.pass()).approved, 1);
    assert.equal((await sched.pass()).approved, 0);
    assert.deepEqual([p.status, toOffList(s)], ['executed', 1]);
    assert.deepEqual(audits.filter((e) => e.type === 'action.redecided').map((e) => e.by), ['approval']);
  });
});

describe('display nits (B9 handoff)', () => {
  test('the sweep marks an approval left executing 5 minutes after its action ran as executed', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    await pickup(s, [ev]).run();
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'sent');
    // As if the write after the run was lost: under 5 minutes it may still be running, so it is left.
    Object.assign(p, { status: 'executing', executingAt: new Date(s.clock.now.getTime() - 4 * MIN) });
    delete p.executedAt;
    await s.sweep.runOnce();
    assert.equal(p.status, 'executing');
    p.executingAt = new Date(s.clock.now.getTime() - 5 * MIN);
    await s.sweep.runOnce();
    assert.equal(p.status, 'executed');
    assert.ok(p.executedAt instanceof Date);
    // An approval `approved` is never swept to executed (redecide leaves one approved only while its action waits).
    Object.assign(p, { status: 'approved' });
    await s.sweep.runOnce();
    assert.equal(p.status, 'approved');
  });

  test('left alone while its action waits, is being decided, or ended unused', async () => {
    for (const [actionStatus, approvalStatus, shown] of [
      ['awaiting-approval', 'approved', 'approved'],
      ['checking', 'executing', 'executing'],
      ['rejected', 'approved', 'approved'],
    ]) {
      const s = askEnv();
      const { ev, toolUseId, p } = await approval(s);
      approve(s, p, { status: approvalStatus, executingAt: s.clock.now });
      s.actionOf(ev.id, toolUseId).status = actionStatus;
      await s.sweep.runOnce();
      assert.equal(p.status, shown, actionStatus);
    }
  });

  test("the model's view shows an unknown outcome as unknown, not done", async () => {
    for (const [status, shown] of [['unknown', 'unknown'], ['sent', 'done']]) {
      const s = askEnv();
      const ev = partnerEvent(s, { addressed: false });
      const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice.' }, ev, { toolUseId: 'toolu_q1' });
      const q = s.questions().find((x) => x._id === ok(out).question_id);
      s.actionOf(ev.id, 'toolu_q1').status = status;
      const m = await s.answer('Not yet, tell them later', { quote: q.sentKeys[0] }).match();
      assert.equal(m.answersQuestion.proposed.status, shown, status);
    }
  });
});
