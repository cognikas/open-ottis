// Panel, "the owner in session" (docs/phase-2b.md §7): the approvals page, talk lines, presence, the Stop switch, the owner gate, hidden characters made visible.
// An in-memory database; fake values only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { hasHiddenCharacters } from '../../policy/proposals.js';
import {
  APPROVAL_AHEAD_MS,
  APPROVAL_ID_RE,
  APPROVAL_OPEN_MS,
  APPROVAL_RUN_MS,
  approvalView,
  approveApproval,
  decisionMode,
  getApproval,
  listApprovals,
  rejectApproval,
} from '../../panel/lib/server/approvals.ts';
import { auditDocument } from '../../panel/lib/server/audit.ts';
import { CARLOS_FIELD, carlosGate, markCarlosAudited, noCarlosMark } from '../../panel/lib/server/carlos.ts';
import { COLLECTIONS, TOOLS_COLLECTIONS } from '../../panel/lib/server/collections.ts';
import { scrubText } from '../../panel/lib/server/mask.ts';
import { PRESENCE_WRITE_MS, presencePing, recordPresence } from '../../panel/lib/server/presence.ts';
import { readStopSwitch, setRunning } from '../../panel/lib/server/stop-switch.ts';
import { cleanTalkText, MAX_TALK_TEXT, postTalkLine, TALK_PICKUP_MS, talkThread, TOOLS_TALK_AUTHOR } from '../../panel/lib/server/talk.ts';
import { isValid } from '../../panel/lib/server/validate.ts';
import { visibleText } from '../../panel/lib/ui/text.ts';
import { MAX_AGE_MS, MAX_FUTURE_MS, TOOLS_TALK_AUTHOR as TOOLS_AUTHOR } from '../../tools/events/model.ts';
import { APPROVAL_ID } from '../../tools/handlers/approved.ts';
import { approvalIdFor } from '../../tools/handlers/ask.ts';
import { QUESTION_OPEN_MS } from '../../tools/handlers/questions.ts';
import { APPROVAL_FRESH_MS } from '../../tools/handlers/send.ts';
import { memDb } from '../tools/send-helpers.js';

const NOW = new Date('2026-12-11T15:00:00.000Z');
const MIN = 60_000;
const CARLOS = { userId: '6650a1b2c3d4e5f6a7b8c9d0', role: 'superadmin' };
const OTHER = { userId: '6650a1b2c3d4e5f6a7b8c9d1', role: 'superadmin' };
const ID = 'apr:0123456789abcdef0123';
const USERS = COLLECTIONS.betterAuth.user;

/** A betterauth_user document as Better Auth's Mongo adapter stores it. */
const user = (who, over = {}) => ({ _id: new ObjectId(who.userId), email: `${who.userId}@example.test`, role: 'superadmin', twoFactorEnabled: true, ...over });
/** The owner user (marked), and another superadmin (not marked). */
function withCarlos(m, carlosOver = {}) {
  m.docs(USERS).push(user(CARLOS, { [CARLOS_FIELD]: true, ...carlosOver }), user(OTHER));
  return m;
}

function stored(over = {}) {
  return {
    _id: ID,
    actionId: 'fake-action-id',
    eventId: 'evt:fake',
    toolUseId: 'toolu_fake',
    claimNonce: 'fake-nonce',
    status: 'pending',
    at: new Date(NOW.getTime() - 10 * MIN),
    tool: 'send_message',
    to: { kind: 'chat', id: 'fake-chat-id@g.us', name: 'Fake Family' },
    text: 'The fake menu is ready.',
    trigger: { chat: 'Fake Carlos chat', sender: 'Fake Carlos', time: '10:00', text: 'Ottis, post the fake menu' },
    ruleId: 'rule:send.carlos-wa-new-recipient',
    reason: 'a new recipient',
    ...over,
  };
}

/** Approvals, with Ottis running (the Stop switch's document, as migration 0007 creates it). */
function approvalsDb(...docs) {
  const m = memDb();
  m.docs(TOOLS_COLLECTIONS.approvals).push(...docs);
  m.docs(TOOLS_COLLECTIONS.state).push({ _id: 'state', running: true, at: NOW });
  return m;
}

const clock = () => NOW;

describe('the approvals page', () => {
  test('the view: known fields only, typed and capped; never the action, the event, the claim or a chat id', () => {
    const v = approvalView(stored({ text: 'x'.repeat(9000), status: 'odd', to: { kind: 'chat', id: 'fake@g.us', name: 42 } }), NOW);
    assert.equal(v.status, 'unknown');
    assert.equal(v.to.name, 'Unknown');
    assert.ok(v.text.endsWith('[…cut]') && v.text.length < 8100);
    const json = JSON.stringify(approvalView(stored(), NOW));
    for (const hidden of ['fake-action-id', 'evt:fake', 'toolu_fake', 'fake-nonce', 'fake-chat-id']) assert.ok(!json.includes(hidden), hidden);
    assert.deepEqual(approvalView(stored(), NOW).trigger, { chat: 'Fake Carlos chat', sender: 'Fake Carlos', time: '10:00', text: 'Ottis, post the fake menu' });
  });

  test('fresh only while approved under 15 minutes ago (the tools run it only then)', () => {
    assert.equal(approvalView(stored({ status: 'approved', approvedAt: new Date(NOW.getTime() - MIN) }), NOW).fresh, true);
    assert.equal(approvalView(stored({ status: 'approved', approvedAt: new Date(NOW.getTime() - APPROVAL_RUN_MS) }), NOW).fresh, false);
    assert.equal(approvalView(stored({ status: 'pending' }), NOW).fresh, false);
  });

  test('approve: the code is checked, then approved by this user now, in one step; audited without the text', async () => {
    const m = approvalsDb(stored());
    let checks = 0;
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => (checks++, 'invalid'), clock), 'code-invalid');
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => (checks++, 'reused'), clock), 'code-reused');
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => (checks++, 'locked'), clock), 'locked');
    assert.equal(m.docs(TOOLS_COLLECTIONS.approvals)[0].status, 'pending', 'a refused code writes nothing');
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => (checks++, 'ok'), clock), 'approved');
    assert.equal(checks, 4);
    const p = m.docs(TOOLS_COLLECTIONS.approvals)[0];
    assert.deepEqual([p.status, p.approvedBy, p.approvedAt.toISOString()], ['approved', CARLOS.userId, NOW.toISOString()]);
    assert.equal(p.actionId, 'fake-action-id', 'nothing else is touched');
    const audits = m.docs(COLLECTIONS.panel.audit);
    // The approval's id is kept whole (its digit run is a hash, not a number).
    assert.deepEqual(audits.map((a) => [a.type, a.target.kind, a.target.id, a.meta.tool, a.meta.again]), [['approval.approve', 'approval', ID, 'send_message', false]]);
    assert.ok(!JSON.stringify(audits).includes('fake menu'));
  });

  test('approve again: an approval approved but not run (stopped) takes a new code and a new time', async () => {
    const m = approvalsDb(stored({ status: 'approved', approvedBy: CARLOS.userId, approvedAt: new Date(NOW.getTime() - 20 * MIN) }));
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => 'ok', clock), 'approved');
    assert.equal(m.docs(TOOLS_COLLECTIONS.approvals)[0].approvedAt.toISOString(), NOW.toISOString());
    assert.equal(m.docs(COLLECTIONS.panel.audit)[0].meta.again, true);
  });

  test('no code is asked for an approval that is not open, too old, or unknown; nothing is written', async () => {
    const never = async () => assert.fail('the code is not checked');
    for (const status of ['executing', 'executed', 'rejected', 'expired']) {
      const m = approvalsDb(stored({ status }));
      assert.equal(await approveApproval(m.db, CARLOS, ID, never, clock), 'not-open', status);
      assert.equal(m.docs(TOOLS_COLLECTIONS.approvals)[0].status, status);
    }
    const old = approvalsDb(stored({ at: new Date(NOW.getTime() - APPROVAL_OPEN_MS) }));
    assert.equal(await approveApproval(old.db, CARLOS, ID, never, clock), 'expired');
    assert.equal(await approveApproval(approvalsDb().db, CARLOS, ID, never, clock), 'not-found');
    assert.equal(await approveApproval(approvalsDb(stored()).db, CARLOS, 'apr:not-an-id', never, clock), 'not-found');
  });

  test('while Ottis is stopped, approve is refused before the code is checked: no code is spent, nothing written', async () => {
    const m = approvalsDb(stored());
    m.docs(TOOLS_COLLECTIONS.state)[0].running = false;
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => assert.fail('no code is checked while stopped'), clock), 'stopped');
    assert.equal(m.docs(TOOLS_COLLECTIONS.approvals)[0].status, 'pending');
    assert.equal(m.docs(COLLECTIONS.panel.audit).length, 0);
    const missing = approvalsDb(stored());
    missing.docs(TOOLS_COLLECTIONS.state).length = 0; // no document reads as stopped too
    assert.equal(await approveApproval(missing.db, CARLOS, ID, async () => assert.fail('no code'), clock), 'stopped');
  });

  test('approved under 15 minutes ago, it waits for the tools: approve is refused before the code check, approvedAt kept', async () => {
    const approvedAt = new Date(NOW.getTime() - 14 * MIN);
    const m = approvalsDb(stored({ status: 'approved', approvedBy: CARLOS.userId, approvedAt }));
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => assert.fail('no code is spent on a waiting approval'), clock), 'waiting');
    const p = m.docs(TOOLS_COLLECTIONS.approvals)[0];
    assert.deepEqual([p.status, p.approvedAt], ['approved', approvedAt]);
    assert.equal(m.docs(COLLECTIONS.panel.audit).length, 0);
    // Past its 15 minutes, approving again takes a code as before.
    p.approvedAt = new Date(NOW.getTime() - APPROVAL_RUN_MS);
    assert.equal(await approveApproval(m.db, CARLOS, ID, async () => 'ok', clock), 'approved');
  });

  test('the decision offered: pending, approve; approved and fresh, reject only; approved and stale, approve again', () => {
    const at = (min) => new Date(NOW.getTime() - min * MIN);
    assert.equal(decisionMode(approvalView(stored(), NOW)), 'pending');
    assert.equal(decisionMode(approvalView(stored({ status: 'approved', approvedAt: at(1) }), NOW)), 'waiting');
    assert.equal(decisionMode(approvalView(stored({ status: 'approved', approvedAt: at(16) }), NOW)), 'again');
  });

  test('an approval approved over 15 minutes ago that the tools skipped shows "approved, not run" and offers approve again', () => {
    const v = approvalView(stored({ status: 'approved', approvedBy: CARLOS.userId, approvedAt: new Date(NOW.getTime() - APPROVAL_RUN_MS - MIN) }), NOW);
    assert.deepEqual([v.status, v.fresh, decisionMode(v)], ['approved', false, 'again']);
  });

  test("the audit keeps a tool approval's id whole, and still masks other ids", () => {
    assert.equal(auditDocument({ type: 'approval.approve', outcome: 'ok', target: { kind: 'approval', id: ID } }).target.id, ID);
    const odd = 'apr:0123456789abcdef01234'; // masked as any id
    assert.equal(auditDocument({ type: 'approval.approve', outcome: 'ok', target: { kind: 'approval', id: odd } }).target.id, scrubText(odd));
    assert.notEqual(scrubText(ID), ID, 'the exemption matters: this id would be masked');
  });

  test('approve loses the race to the tools or a reject: not written', async () => {
    const m = approvalsDb(stored());
    const check = async () => {
      m.docs(TOOLS_COLLECTIONS.approvals)[0].status = 'rejected'; // decided while the code was checked
      return 'ok';
    };
    assert.equal(await approveApproval(m.db, CARLOS, ID, check, clock), 'not-open');
    assert.equal(m.docs(TOOLS_COLLECTIONS.approvals)[0].status, 'rejected');
    assert.equal(m.docs(COLLECTIONS.panel.audit).length, 0);
  });

  test('reject: no code; pending or approved only; audited', async () => {
    const m = approvalsDb(stored());
    assert.equal(await rejectApproval(m.db, CARLOS, ID, clock), 'rejected');
    const p = m.docs(TOOLS_COLLECTIONS.approvals)[0];
    assert.deepEqual([p.status, p.rejectedBy, p.rejectedAt.toISOString()], ['rejected', CARLOS.userId, NOW.toISOString()]);
    assert.equal(await rejectApproval(m.db, CARLOS, ID, clock), 'not-open');
    assert.equal(await rejectApproval(approvalsDb(stored({ status: 'executing' })).db, CARLOS, ID, clock), 'not-open');
    assert.equal(await rejectApproval(approvalsDb(stored({ status: 'approved' })).db, CARLOS, ID, clock), 'rejected');
    assert.equal(await rejectApproval(approvalsDb().db, CARLOS, ID, clock), 'not-found');
    assert.deepEqual(m.docs(COLLECTIONS.panel.audit).map((a) => a.type), ['approval.reject']);
  });

  test('the list: open ones oldest first, then the decided ones; one by id', async () => {
    const at = (min) => new Date(NOW.getTime() - min * MIN);
    const m = approvalsDb(
      stored({ _id: 'apr:00000000000000000001', at: at(5) }),
      stored({ _id: 'apr:00000000000000000002', at: at(30), status: 'approved', approvedAt: at(2) }),
      stored({ _id: 'apr:00000000000000000003', at: at(60), status: 'executed' }),
      stored({ _id: 'apr:00000000000000000004', at: at(10), status: 'rejected' }),
    );
    const { open, recent } = await listApprovals(m.db, NOW);
    assert.deepEqual(open.map((a) => a.id), ['apr:00000000000000000002', 'apr:00000000000000000001']);
    assert.deepEqual(recent.map((a) => a.id), ['apr:00000000000000000004', 'apr:00000000000000000003']);
    assert.equal((await getApproval(m.db, 'apr:00000000000000000003', NOW))?.status, 'executed');
    assert.equal(await getApproval(m.db, 'apr:zz', NOW), null);
  });

  test('the inputs: B9 ids and six-digit codes only', () => {
    assert.ok(isValid('toolApprovalDecision', { id: ID, code: '123456' }));
    assert.ok(!isValid('toolApprovalDecision', { id: ID, code: '12345' }));
    assert.ok(!isValid('toolApprovalDecision', { id: 'apr:XYZ', code: '123456' }));
    assert.ok(!isValid('toolApprovalDecision', { id: ID, code: '123456', approvedBy: 'someone' }));
    assert.ok(isValid('toolApprovalId', { id: ID }));
    assert.ok(isValid('stopSwitch', { running: false }));
    assert.ok(!isValid('stopSwitch', { running: 'false' }));
  });
});

describe('the talk page', () => {
  test("a line is {at, userId, text}: the server's time and the session's user; audited by length, never by text", async () => {
    const m = memDb();
    const id = await postTalkLine(m.db, CARLOS, 'Fake question for Ottis', NOW);
    const [line] = m.docs(TOOLS_COLLECTIONS.talk);
    assert.deepEqual(Object.keys(line).sort(), ['_id', 'at', 'text', 'userId']);
    assert.deepEqual([String(line._id), line.userId, line.text, line.at.toISOString()], [id, CARLOS.userId, 'Fake question for Ottis', NOW.toISOString()]);
    const [a] = m.docs(COLLECTIONS.panel.audit);
    assert.deepEqual([a.type, a.actor.userId, a.meta.length], ['talk.send', CARLOS.userId, 23]);
    assert.ok(!JSON.stringify(a).includes('Fake question'));
  });

  test('the text: line breaks as LF, trimmed; never empty, too long, or with a hidden character', () => {
    assert.equal(cleanTalkText('  a\r\nb\rc\td  '), 'a\nb\nc\td');
    assert.equal(cleanTalkText('   \n '), null);
    assert.equal(cleanTalkText('x'.repeat(MAX_TALK_TEXT)), 'x'.repeat(MAX_TALK_TEXT));
    assert.equal(cleanTalkText('x'.repeat(MAX_TALK_TEXT + 1)), null);
    for (const bad of ['a\u0000b', 'a\u001bb', 'a\u007fb', 'a\u000bb']) assert.equal(cleanTalkText(bad), null);
    // Tag characters, RLO, ZWSP, C1, the line separator, Hangul and Braille fillers.
    for (const bad of ['hi\u{E0041}\u{E0042}', 'pay \u202Eevil\u202C', 'a\u200Bb', 'line\u0085two', 'a\u2028b', 'x\u3164y', 'x\u115Fy', 'x\uFFA0y', 'x\u2800y', 'x\uFE0F\uFE0Fy', 'x\u{E0100}y']) {
      assert.equal(cleanTalkText(bad), null, JSON.stringify(bad));
    }
    // An emoji with its presentation selector passes, as in tool inputs.
    assert.equal(cleanTalkText('I \u2764\uFE0F the fake menu'), 'I \u2764\uFE0F the fake menu');
    assert.ok(isValid('talkSend', { text: 'hello' }));
    assert.ok(!isValid('talkSend', { text: 'hello', userId: 'u-other' }));
    assert.ok(!isValid('talkSend', { text: '' }));
  });

  test("refuses exactly what the tools' input rule refuses (one rule, policy/proposals.js)", () => {
    const cases = ['plain', 'tab\there', 'a\u00A0b', 'caf\u00E9', '\u{1F44D}\u{1F3FD}', '\u2764\uFE0F', 'a\u200Db', '\u{1F468}\u200D\u{1F469}', 'a\u00ADb', 'a\u034Fb', 'a\u180Bb', 'a\u{F0000}b', 'a\u0378b', 'a\u2029b', 'a\uFEFFb', 'x\u2800y', 'x\u3164y'];
    for (const c of cases) assert.equal(cleanTalkText(c) === null, hasHiddenCharacters(c), JSON.stringify(c));
  });

  test("the thread: his lines and Ottis's, oldest first, with what became of his", async () => {
    assert.equal(TOOLS_TALK_AUTHOR, TOOLS_AUTHOR);
    const m = memDb();
    const at = (min) => new Date(NOW.getTime() - min * MIN);
    m.docs(TOOLS_COLLECTIONS.talk).push(
      { _id: new ObjectId(), at: at(5), userId: CARLOS.userId, text: 'first', eventId: 'evt:fake-1' },
      { _id: new ObjectId(), at: at(4), userId: TOOLS_TALK_AUTHOR, text: 'a reply', kind: 'reply' },
      { _id: new ObjectId(), at: at(3), userId: CARLOS.userId, text: 'second', skipped: 'not-carlos' },
      { _id: new ObjectId(), at: at(2), userId: 'u-someone-else', text: 'odd', skipped: 'not-carlos' },
      { _id: new ObjectId(), at: at(1), userId: CARLOS.userId, text: 'third' },
    );
    const lines = await talkThread(m.db, CARLOS.userId, NOW);
    assert.deepEqual(
      lines.map((l) => [l.author, l.kind, l.text, l.state, l.why]),
      [
        ['you', null, 'first', 'taken', null],
        ['ottis', 'reply', 'a reply', null, null],
        ['you', null, 'second', 'not-used', 'not-carlos'],
        ['other', null, 'odd', 'not-used', 'not-carlos'],
        ['you', null, 'third', 'waiting', null],
      ],
    );
  });

  test('a line of his the tools never picked up (older than they read) shows not picked up', async () => {
    assert.equal(TALK_PICKUP_MS, MAX_AGE_MS);
    const m = memDb();
    m.docs(TOOLS_COLLECTIONS.talk).push(
      { _id: new ObjectId(), at: new Date(NOW.getTime() - TALK_PICKUP_MS - MIN), userId: CARLOS.userId, text: 'old' },
      { _id: new ObjectId(), at: new Date(NOW.getTime() - TALK_PICKUP_MS + MIN), userId: CARLOS.userId, text: 'recent' },
    );
    assert.deepEqual((await talkThread(m.db, CARLOS.userId, NOW)).map((l) => [l.text, l.state]), [['old', 'not-picked-up'], ['recent', 'waiting']]);
  });
});

describe('presence', () => {
  test("a ping counts for the Carlos user only: another superadmin, two marked users, a banned Carlos write nothing", async () => {
    const P = COLLECTIONS.panel.presence;
    const carlos = withCarlos(memDb());
    assert.deepEqual(await presencePing(carlos.db, CARLOS.userId, NOW), { counted: true });
    assert.deepEqual(await presencePing(carlos.db, OTHER.userId, NOW), { counted: false });
    assert.deepEqual(carlos.docs(P).map((d) => d._id), [CARLOS.userId]);
    const two = withCarlos(memDb());
    two.docs(USERS)[1][CARLOS_FIELD] = true;
    assert.deepEqual(await presencePing(two.db, CARLOS.userId, NOW), { counted: false });
    const banned = withCarlos(memDb(), { banned: true });
    assert.deepEqual(await presencePing(banned.db, CARLOS.userId, NOW), { counted: false });
    assert.equal(two.docs(P).length + banned.docs(P).length, 0);
  });

  test("written at most once a minute, keyed by the user's id", async () => {
    const m = memDb();
    const P = COLLECTIONS.panel.presence;
    assert.equal(await recordPresence(m.db, CARLOS.userId, NOW), true);
    assert.equal(await recordPresence(m.db, CARLOS.userId, new Date(NOW.getTime() + 30_000)), false);
    assert.equal(m.docs(P)[0].at.toISOString(), NOW.toISOString());
    const later = new Date(NOW.getTime() + PRESENCE_WRITE_MS);
    assert.equal(await recordPresence(m.db, CARLOS.userId, later), true);
    assert.deepEqual(m.docs(P).map((d) => [d._id, d.at.toISOString()]), [[CARLOS.userId, later.toISOString()]]);
  });
});

describe('the Stop switch', () => {
  test('updated, never inserted; audited and alerted either way', async () => {
    const m = withCarlos(memDb());
    const S = TOOLS_COLLECTIONS.state;
    m.docs(S).push({ _id: 'state', running: true, at: new Date(NOW.getTime() - 60 * MIN) });
    assert.deepEqual(await readStopSwitch(m.db), { running: true, present: true, at: new Date(NOW.getTime() - 60 * MIN).toISOString(), by: null });
    assert.equal(await setRunning(m.db, CARLOS, false, NOW), 'set');
    assert.deepEqual([m.docs(S)[0].running, m.docs(S)[0].by], [false, CARLOS.userId]);
    assert.equal((await readStopSwitch(m.db)).running, false);
    assert.equal(await setRunning(m.db, CARLOS, true, NOW), 'set');
    assert.deepEqual(m.docs(COLLECTIONS.panel.audit).map((a) => [a.type, a.outcome, a.meta.running, a.meta.was]), [
      ['ottis.stop-switch', 'ok', false, true],
      ['ottis.stop-switch', 'ok', true, false],
    ]);
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => [a.type, a.severity, a.ids.kind, a.ids.userId]), [
      ['ottis.stop-switch', 'critical', 'stopped', CARLOS.userId],
      ['ottis.stop-switch', 'critical', 'running', CARLOS.userId],
    ]);
  });

  test('off by any superadmin; on again by the Carlos user only (refused and audited for another, nothing written)', async () => {
    const m = withCarlos(memDb());
    const S = TOOLS_COLLECTIONS.state;
    m.docs(S).push({ _id: 'state', running: true, at: NOW });
    assert.equal(await setRunning(m.db, OTHER, false, NOW), 'set');
    assert.equal(m.docs(S)[0].running, false);
    assert.equal(await setRunning(m.db, OTHER, true, NOW), 'denied');
    assert.deepEqual([m.docs(S)[0].running, m.docs(S)[0].by], [false, OTHER.userId]);
    const denied = m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'access.denied');
    assert.deepEqual(denied.map((a) => [a.actor.userId, a.meta.what]), [[OTHER.userId, 'action:ottis:start']]);
    assert.deepEqual(m.docs(COLLECTIONS.panel.alerts).map((a) => a.ids.kind), ['stopped'], 'no alert for a refused start');
    // A demoted owner is not the owner user any more.
    m.docs(USERS)[0].role = 'admin';
    assert.equal(await setRunning(m.db, CARLOS, true, NOW), 'denied');
    m.docs(USERS)[0].role = 'superadmin';
    assert.equal(await setRunning(m.db, CARLOS, true, NOW), 'set');
    assert.equal(m.docs(S)[0].running, true);
  });

  test('a missing document stays missing (read as stopped), and the failure is audited', async () => {
    const m = withCarlos(memDb());
    assert.deepEqual(await readStopSwitch(m.db), { running: false, present: false, at: null, by: null });
    assert.equal(await setRunning(m.db, CARLOS, true, NOW), 'missing');
    assert.equal(m.docs(TOOLS_COLLECTIONS.state).length, 0);
    assert.deepEqual(m.docs(COLLECTIONS.panel.audit).map((a) => [a.type, a.outcome]), [['ottis.stop-switch', 'failed']]);
    assert.equal(m.docs(COLLECTIONS.panel.alerts).length, 0);
  });

  test('anything but exactly true reads as stopped', async () => {
    const m = memDb();
    m.docs(TOOLS_COLLECTIONS.state).push({ _id: 'state', running: 'true' });
    assert.equal((await readStopSwitch(m.db)).running, false);
  });
});

describe('hidden characters, made visible', () => {
  test('bidi, zero-width, tags, controls, separators and fillers are shown as [U+XXXX]; line feeds, tabs and plain text stay', () => {
    const v = visibleText('pay \u202Eevil\u202C now\u200B\r\nline 2\tend \u{E0041} \u2028 \u00E9 \u3164 \u2800 \u0085');
    assert.equal(v.text, 'pay [U+202E]evil[U+202C] now[U+200B][U+000D]\nline 2\tend [U+E0041] [U+2028] \u00E9 [U+3164] [U+2800] [U+0085]');
    assert.equal(v.hidden, 9);
    assert.deepEqual(visibleText('Hola, \u00BFqu\u00E9 tal?\nBien.'), { text: 'Hola, \u00BFqu\u00E9 tal?\nBien.', hidden: 0 });
  });

  test('emoji stay as they are (B11 review): a presentation selector after a visible character, a joiner between pictographs', () => {
    const kept = [
      'I \u2764\uFE0F you', // heart with its emoji selector
      '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} hi', // a family
      '\u2764\uFE0F\u200D\u{1F525}', // heart on fire: the joiner after the selector
      '\u{1F468}\u{1F3FD}\u200D\u{1F4BB}', // a skin tone before the joiner
      '\u{1F44D}\u{1F3FD}', // a skin tone
      '\u{1F1F5}\u{1F1EA}', // a flag
      '1\uFE0F\u20E3', // a keycap
      'Hola \u{1F642}',
    ];
    for (const t of kept) assert.deepEqual(visibleText(t), { text: t, hidden: 0 }, JSON.stringify(t));
    // Anything else is still shown: a joiner between letters or at the start, a second selector, one after a space.
    assert.deepEqual(visibleText('a\u200Db'), { text: 'a[U+200D]b', hidden: 1 });
    assert.deepEqual(visibleText('\u200D\u{1F468}'), { text: '[U+200D]\u{1F468}', hidden: 1 });
    assert.deepEqual(visibleText('x\uFE0F\uFE0F'), { text: 'x\uFE0F[U+FE0F]', hidden: 1 });
    assert.deepEqual(visibleText(' \uFE0F'), { text: ' [U+FE0F]', hidden: 1 });
  });
});

describe("the panel's copies of the tools' values", () => {
  test('15 minutes to run, 2 minutes ahead, 24 hours open, the approval id', () => {
    assert.equal(APPROVAL_RUN_MS, APPROVAL_FRESH_MS);
    assert.equal(APPROVAL_AHEAD_MS, MAX_FUTURE_MS);
    assert.equal(APPROVAL_OPEN_MS, QUESTION_OPEN_MS);
    assert.equal(APPROVAL_ID_RE.source, APPROVAL_ID.source);
    const id = approvalIdFor({ eventId: 'evt:20261211-fakeevt001', toolUseId: 'toolu_fake' });
    assert.ok(APPROVAL_ID_RE.test(id), id);
    assert.ok(isValid('toolApprovalId', { id }));
  });
});

describe('the Carlos gate (behind requireCarlosPage and requireCarlosAction)', () => {
  const fresh = new Date(NOW.getTime() - MIN);
  const stale = new Date(NOW.getTime() - 11 * MIN);
  const gate = (m, who, stepUpAt, critical) => carlosGate(m.db, { ...who, stepUpAt }, { what: 'action:talk:send', critical }, NOW);

  test('the Carlos user passes; a critical action needs his step-up from the last 10 minutes', async () => {
    const m = withCarlos(memDb());
    assert.equal(await gate(m, CARLOS, null), 'ok');
    assert.equal(await gate(m, CARLOS, stale, 'talk:send'), 'step-up');
    assert.equal(await gate(m, CARLOS, fresh, 'talk:send'), 'ok');
    assert.equal(m.docs(COLLECTIONS.panel.audit).length, 0);
  });

  test('another superadmin, two marked users, a banned Carlos: denied and audited, never asked for a code', async () => {
    const other = withCarlos(memDb());
    assert.equal(await gate(other, OTHER, stale, 'talk:send'), 'denied');
    const two = withCarlos(memDb());
    two.docs(USERS)[1][CARLOS_FIELD] = true;
    assert.equal(await gate(two, CARLOS, fresh, 'talk:send'), 'denied');
    const banned = withCarlos(memDb(), { banned: true });
    assert.equal(await gate(banned, CARLOS, fresh), 'denied');
    for (const m of [other, two, banned]) {
      assert.deepEqual(m.docs(COLLECTIONS.panel.audit).map((a) => [a.type, a.meta.what]), [['access.denied', 'action:talk:send']]);
    }
  });

  test("no mark at all is told apart (the denied page's hint to superadmins)", async () => {
    assert.equal(await noCarlosMark(memDb().db), true);
    assert.equal(await noCarlosMark(withCarlos(memDb()).db), false);
    assert.equal(await noCarlosMark(withCarlos(memDb(), { [CARLOS_FIELD]: false }).db), false, 'any value counts as set up');
  });
});

describe('the bootstrap mark is audited, or taken off', () => {
  test('the audit entry written: marked; the audit down: the mark comes off again', async () => {
    const ok = memDb();
    ok.docs(USERS).push(user(CARLOS));
    assert.deepEqual(await markCarlosAudited(ok.db, `${CARLOS.userId}@example.test`, NOW), { ok: true, userId: CARLOS.userId });
    assert.deepEqual(ok.docs(COLLECTIONS.panel.audit).map((a) => [a.type, a.actor.userId, a.target.id]), [['user.carlos', 'cli:bootstrap', CARLOS.userId]]);
    const down = memDb();
    down.docs(USERS).push(user(CARLOS));
    down.fail.add(COLLECTIONS.panel.audit);
    assert.deepEqual(await markCarlosAudited(down.db, `${CARLOS.userId}@example.test`, NOW), { ok: false, why: 'audit' });
    assert.equal(CARLOS_FIELD in down.docs(USERS)[0], false);
  });
});
