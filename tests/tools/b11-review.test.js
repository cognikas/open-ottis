// The tools' side of the pickup review: talk lines reach the model without hidden characters; presence is the
// owner user's own ping; each approval runs on its own clock; a skipped approval stays approved; a run the Stop
// switch held is not a use; the sweep is not starved. In-memory Mongo, OpenWA fake, fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { approvalView } from '../../panel/lib/server/approvals.ts';
import { visibleText } from '../../panel/lib/ui/text.ts';
import { buildDirectory } from '../../rules/index.js';
import { intakeFacts, withoutHidden } from '../../tools/events/view.ts';
import { FAILURE_AUDIT_MS, runApproved } from '../../tools/handlers/approved.ts';
import { carlosActiveInSession } from '../../tools/handlers/facts.ts';
import { APPROVAL_FRESH_MS } from '../../tools/handlers/send.ts';
import { approve, askEnv, MIN, ok, WA } from './ask-helpers.js';
import { policyDocs, ruleset } from './events-helpers.js';
import { memDb } from './send-helpers.js';

const NOW = new Date('2026-12-11T15:00:00.000Z');

describe('a talk line reaches the model without hidden characters', () => {
  const HIDDEN = 'pay \u202Eevil\u202C now\u200B x\u3164y\u2800z\u0085\u2028\u{E0041}\u{E0042} \u115F\uFFA0end';

  test('withoutHidden: bidi, zero-width, tags, C1, separators and fillers go; emoji and line feeds stay', () => {
    assert.equal(withoutHidden(HIDDEN), 'pay evil now xyz end');
    const kept = 'I \u2764\uFE0F it\n\u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F44D}\u{1F3FD} \u{1F1F5}\u{1F1EA}\ttab';
    assert.equal(withoutHidden(kept), kept);
    assert.equal(withoutHidden('a\u200Db \u200D\u{1F468} x\uFE0F\uFE0F'), 'ab \u{1F468} x\uFE0F');
  });

  test("the same characters as the panel's visibleText marks (parity over a case list)", () => {
    const cases = [HIDDEN, 'plain', '\u2764\uFE0F\u200D\u{1F525}', '\u{1F468}\u{1F3FD}\u200D\u{1F4BB}', '1\uFE0F\u20E3', 'a\u00ADb', 'a\uFEFFb', 'a\u0378b', 'a\u{F0000}b', 'a\u034Fb', 'line\r\nnext'];
    for (const c of cases) {
      const marked = visibleText(c).text.replace(/\[U\+[0-9A-F]{4,6}\]/g, '');
      assert.equal(withoutHidden(c), marked, JSON.stringify(c));
    }
  });

  test('talkFacts: the view the model reads holds the stripped text', async () => {
    const directory = buildDirectory(policyDocs());
    const line = { id: new ObjectId().toHexString(), userId: new ObjectId().toHexString(), text: HIDDEN, at: NOW };
    const event = { _id: 'evt:20261211-fakeevt003', kind: 'carlos-session', source: 'tools', at: NOW, dedupeKey: `talk:${line.id}`, raw: { talkId: line.id, userId: line.userId, text: line.text }, status: 'new' };
    const out = await intakeFacts(event, { trust: 'carlos-session' }, line, { db: memDb().db, directory, rules: ruleset().rules, now: NOW });
    assert.equal(out.ok, true, out.code);
    assert.equal(out.facts.view.message.text, 'pay evil now xyz end');
  });
});

describe("the Carlos user's presence", () => {
  test("another user's newer ping never counts as his", async () => {
    const m = memDb();
    const carlos = new ObjectId();
    const other = new ObjectId();
    m.docs('betterauth_user').push(
      { _id: carlos, role: 'superadmin', twoFactorEnabled: true, banned: false, ottisCarlos: true },
      { _id: other, role: 'superadmin', twoFactorEnabled: true, banned: false },
    );
    const at = (min) => new Date(NOW.getTime() - min * MIN);
    m.docs('ottismanager_presence').push({ _id: carlos.toHexString(), at: at(12) }, { _id: other.toHexString(), at: at(1) }, { _id: 'presence:fake', userId: other.toHexString(), at: at(1) });
    assert.equal(await carlosActiveInSession(m.db, NOW), false);
    m.docs('ottismanager_presence')[0].at = at(1);
    assert.equal(await carlosActiveInSession(m.db, NOW), true);
  });
});

/** An owner approval for a send to a chat outside the directory (as approved.test.js). */
async function approval(s, toolUseId = 'toolu_appr', text = 'The fake menu is ready.') {
  const ref = 'ref:abcdefabcdef';
  const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu in that other group', seenChats: [{ ref, waId: WA.offList }] });
  assert.equal(ok(await s.call('send_message', { chat_id: ref, text }, ev, { toolUseId })).status, 'awaiting_approval');
  return { ev, toolUseId, p: s.approvals().find((x) => x.toolUseId === toolUseId) };
}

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

describe('the pickup, B11 review', () => {
  test("each approval is checked on its own clock, not the pass's start", async () => {
    const s = askEnv();
    const { ev, p } = await approval(s);
    approve(s, p, { approvedAt: new Date(s.clock.now.getTime() - APPROVAL_FRESH_MS + MIN) }); // fresh at the pass's start
    const later = new Date(s.clock.now.getTime() + 2 * MIN); // the pass reached it 2 minutes on
    const k = pickup(s, [ev], { clock: () => later });
    assert.equal(await k.run(), 0);
    assert.deepEqual([p.status, toOffList(s)], ['approved', 0]);
    assert.equal(await pickup(s, [ev]).run(), 1, 'on time, it runs');
  });

  test('a failing approval is retried every pass, audited the first time, then at most every 5 minutes', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    const failures = new Map();
    const k = pickup(s, [ev], { failures, send: { ...s.deps, onAsk: s.hook, db: () => { throw new Error('fake: down'); } } });
    const quiet = console.error;
    let logged = 0;
    console.error = () => void (logged += 1);
    try {
      for (let i = 0; i < 6; i += 1) {
        await k.run();
        s.clock.now = new Date(s.clock.now.getTime() + MIN);
      }
    } finally {
      console.error = quiet;
    }
    // Passes at 0..5 minutes: audited at 0 and at 5.
    assert.deepEqual(k.audits.map((a) => [a.type, a.by, a.refId, a.eventId, a.toolUseId, a.outcome, a.error]), [
      ['action.redecided', 'approval', p._id, ev.id, toolUseId, 'error', 'unavailable'],
      ['action.redecided', 'approval', p._id, ev.id, toolUseId, 'error', 'unavailable'],
    ]);
    assert.equal(logged, 2);
    assert.equal(k.audits[1].at.getTime() - k.audits[0].at.getTime(), FAILURE_AUDIT_MS);
    assert.equal(p.status, 'approved', 'still there to retry');
  });

  test('an approval skipped because its event cannot be known stays approved, past its 15 minutes: never executed', async () => {
    const s = askEnv();
    const { p } = await approval(s);
    approve(s, p);
    assert.equal(await pickup(s, []).run(), 0);
    s.clock.now = new Date(s.clock.now.getTime() + APPROVAL_FRESH_MS + MIN);
    assert.equal(await pickup(s, []).run(), 0);
    await s.sweep.runOnce();
    assert.equal(p.status, 'approved');
    // The panel shows it as approved but not run, and offers to approve it again.
    const v = approvalView(p, s.clock.now);
    assert.deepEqual([v.status, v.fresh], ['approved', false]);
  });

  test('the Stop switch going off between the check and the send: held, not used; the action waits for its approval again', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    const before = { ...s.actionOf(ev.id, toolUseId) };
    approve(s, p);
    // The Stop switch flips right after redecide's own check, at the approval's claim.
    const collection = s.db.collection;
    let flipped = false;
    s.db.collection = (name) => {
      const c = collection(name);
      if (name !== 'ottistools_approvals') return c;
      return Object.assign(Object.create(c), {
        updateOne: async (f, u, o) => {
          const r = await c.updateOne(f, u, o);
          if (!flipped && u?.$set?.status === 'executing') {
            flipped = true;
            s.mem.docs('ottistools_state')[0].running = false;
          }
          return r;
        },
      });
    };
    const k = pickup(s, [ev]);
    await k.run();
    assert.ok(flipped);
    const a = s.actionOf(ev.id, toolUseId);
    assert.deepEqual([a.status, a.ruleId, a.approvalId, p.status, toOffList(s)], ['awaiting-approval', before.ruleId, before.approvalId, 'approved', 0]);
    assert.equal('heldUntil' in a, false);
    assert.deepEqual(a.proposed, before.proposed);
    // Stopped, nothing runs; once Ottis runs again (still within its 15 minutes), it runs once.
    assert.equal(await k.run(), 0);
    s.mem.docs('ottistools_state')[0].running = true;
    assert.equal(await k.run(), 1);
    assert.deepEqual([s.actionOf(ev.id, toolUseId).status, p.status, toOffList(s)], ['sent', 'executed', 1]);
  });
});

describe('the sweep, B11 review', () => {
  test('approvals waiting approved under a long Stop never starve a stale executing one', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    await pickup(s, [ev]).run();
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'sent');
    Object.assign(p, { status: 'executing', executingAt: new Date(s.clock.now.getTime() - 6 * MIN) }); // the write after the run was lost
    delete p.executedAt;
    const waiting = Array.from({ length: 60 }, (_, i) => ({ _id: `apr:${i.toString(16).padStart(20, '0')}`, status: 'approved', at: s.clock.now, approvedAt: s.clock.now }));
    s.mem.docs('ottistools_approvals').unshift(...waiting);
    await s.sweep.runOnce();
    assert.equal(p.status, 'executed');
    assert.ok(waiting.every((w) => w.status === 'approved'));
  });
});
