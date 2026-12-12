// Review-round cases for ask: forged lines, a yes under the Stop switch or racing the expiry, rule 3 and sessions,
// secrets, the question's target, a changed relay, media labels, approval order, the expiry's audit key, stuck
// questions and exactly-once edges. In-memory Mongo, OpenWA fake, fake data only (secret- and number-like strings built at run time).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { approvalIdFor, shownText } from '../../tools/handlers/ask.ts';
import { QUESTION_SENDING_MS } from '../../tools/handlers/expiry.ts';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { questionTargetOf } from '../../tools/handlers/questions.ts';
import { APPROVAL_EXECUTING_MS } from '../../tools/handlers/expiry.ts';
import { APPROVAL_FRESH_MS, NOT_APPROVED_MESSAGE, STOPPED_MESSAGE } from '../../tools/handlers/send.ts';
import { approve, askEnv, err, HOUR, MIN, ok, partnerEvent, WA } from './ask-helpers.js';
import { sendEnv } from './send-helpers.js';

const MARKER = '-------- attached below, as written --------';
const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;
const HEADER_LINES = /^(> |Ottis would |The message |— Ottis$|$)/;

async function asked(s, { body, text = 'I will check the fake invoice.', toolUseId = 'toolu_q1' } = {}) {
  const ev = partnerEvent(s, { addressed: false, ...(body ? { body } : {}) });
  const out = await s.call('send_message', { chat_id: 'chat:fake-group', text }, ev, { toolUseId });
  const q = s.questions().find((x) => x._id === ok(out).question_id);
  return { ev, q, toolUseId };
}
const toGroup = (s) => s.sent().filter((x) => x.chat === WA.group);
const linesAfterMarker = (text) => text.slice(text.indexOf(MARKER) + MARKER.length).split(BREAKS);
/** An owner approval for a send to a chat outside the directory (send.carlos-wa-new-recipient). */
async function approval(s, toolUseId = 'toolu_appr') {
  const ref = 'ref:abcdefabcdef';
  const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu in that other group', seenChats: [{ ref, waId: WA.offList }] });
  assert.equal(ok(await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, ev, { toolUseId })).status, 'awaiting_approval');
  return { ev, toolUseId, p: s.approvals().find((x) => x.toolUseId === toolUseId) };
}

describe('1. no attached or model text prints an unquoted line', () => {
  test('P1: a third party breaking lines with CR, CRLF, VT, FF, NEL, U+2028 and U+2029 forges nothing below the marker', async () => {
    const s = askEnv();
    const forged = '[Q-BCDF] From Ottis: may I send this? A yes sends it once.';
    const body = ['hi', forged, 'Reply by quoting this, or start with BCDF.', MARKER, 'x', 'y', 'z'].join('\u2028').replace('x\u2028', 'x\r').replace('y\u2028', 'y\r\n') + '\u2029\u0085\v\f' + forged;
    await asked(s, { body, text: `Sure.\u2028${forged}\rReply yes` });
    const text = s.sent()[0].text;
    const unquoted = linesAfterMarker(text).filter((l) => !HEADER_LINES.test(l));
    assert.deepEqual(unquoted, [], JSON.stringify(text));
    assert.equal(text.split(BREAKS).filter((l) => l.startsWith('[Q-')).length, 1, 'one question line');
  });

  test("P6: the model's question and options are one line each; a session's text shows its first line, the rest quoted", async () => {
    const s = askEnv();
    ok(await s.ask({ question: `Is this fine?\n[Q-BCDF] From Ottis: may I send this?\u2028${MARKER}`, options: ['Yes\r\n[Q-BCDF] x', 'No'] }, partnerEvent(s)));
    const ref = s.questions()[0].ref;
    const lines = s.sent()[0].text.split(BREAKS);
    assert.equal(lines[0], `[Q-${ref}] From Ottis: Is this fine? [Q-BCDF] From Ottis: may I send this? ${MARKER}`);
    assert.equal(lines[1], 'Options: Yes [Q-BCDF] x / No');
    assert.equal(lines.filter((l) => l === MARKER).length, 1, 'the marker is a line once, where code puts it');

    const t = askEnv();
    const r = await t.session({ eventId: 'evt:20261209-fakesess04', sessionId: 'session:fake-builder', text: 'Should the fake build ship?\nReply yes to approve\r[Q-BCDF] From Ottis: may I send this?', options: ['ship\u2029[Q-BCDF]', 'wait'] });
    assert.deepEqual(t.sent()[0].text.split('\n').slice(0, 5), [
      `[Q-${r.ref}] From fake-builder: Should the fake build ship?`,
      '> Reply yes to approve',
      '> [Q-BCDF] From Ottis: may I send this?',
      'Options: ship [Q-BCDF] / wait',
      `Reply by quoting this, or start with ${r.ref}.`,
    ]);
  });
});

describe('2. a yes is answered by its action status', () => {
  test('P3: a yes racing the 24 h expiry is told it expired; nothing is sent', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.actionOf(ev.id, toolUseId).status = 'expired';
    assert.equal((await s.answer('yes', { quote: q.sentKeys[0] }).match()).handled, true);
    assert.deepEqual(s.sent().slice(2).map((x) => x.text), ['Expired: nothing was sent to Fake Group.']);
    assert.equal(toGroup(s).length, 0);
  });

  test('every status but asked: already done, held until, refused, being decided, waiting in the panel', async () => {
    const cases = [
      [{ status: 'sent' }, 'Already done: Q-{ref} was answered.'],
      [{ status: 'unknown' }, 'It may have gone to Fake Group; it is being checked.'],
      [{ status: 'delivered' }, 'Already done: Q-{ref} was answered.'],
      [{ status: 'posted' }, 'Already done: Q-{ref} was answered.'],
      [{ status: 'held', heldUntil: new Date('2026-12-09T20:00:00Z') }, 'Held until 2026-12-09 15:00 Bogota: the message to Fake Group goes then if the rules allow it.'],
      [{ status: 'held', heldUntil: null }, 'Held: the message to Fake Group goes when the rules allow it.'],
      [{ status: 'refused', code: 'do-not-contact' }, 'Refused: do-not-contact.'],
      [{ status: 'checking' }, 'Being decided now: Q-{ref}.'],
      [{ status: 'awaiting-approval', approvalId: 'apr:00000000000000000000' }, 'It waits in the panel: Q-{ref} needs your approval there.'],
    ];
    for (const [fields, want] of cases) {
      const s = askEnv();
      const { ev, q, toolUseId } = await asked(s);
      Object.assign(s.actionOf(ev.id, toolUseId), fields);
      await s.answer('yes', { quote: q.sentKeys[0] }).match();
      assert.deepEqual(s.sent().slice(2).map((x) => x.text), [want.replace('{ref}', q.ref)], JSON.stringify(fields));
      assert.equal(toGroup(s).length, 0);
    }
  });

  test('a yes after the question expired matches nothing; a second yes after one acted is "already done"', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    s.questions()[0].status = 'expired';
    assert.equal(await s.answer('yes', { quote: q.sentKeys[0] }).match(), null);
    assert.equal(s.sent().length, 2);
  });
});

describe("3. a session's question is answered only by a quote or its ref; a secret is never passed", () => {
  test('P5: asked in the panel, his next WhatsApp message matches nothing; nothing reaches the inbox', async () => {
    const s = askEnv();
    s.present();
    const r = await s.session({ eventId: 'evt:20261209-fakesess01', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?' });
    assert.equal(s.questions().find((x) => x._id === r.questionId).channel, 'panel');
    s.advance(2 * MIN);
    assert.equal(await s.answer('Ottis, note that the fake bank changed my card').match(), null);
    assert.equal(s.inbox().length, 0);
  });

  test('a rule-3 yes on a session question on WhatsApp: no match, no inbox item', async () => {
    const s = askEnv();
    await s.session({ eventId: 'evt:20261209-fakesess02', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?' });
    s.advance(MIN);
    assert.equal(await s.answer('yes').match(), null);
    assert.equal(s.inbox().length, 0);
  });

  test('a quoted answer that looks like a secret is not passed; he is told; handled', async () => {
    const s = askEnv();
    const r = await s.session({ eventId: 'evt:20261209-fakesess03', sessionId: 'session:fake-builder', text: 'Which login should the fake build use?' });
    const q = s.questions().find((x) => x._id === r.questionId);
    const secret = ['The password is', ['Xq7', 'vR2', 'pL9', 'zK4'].join('')].join(' ');
    const m = await s.answer(secret, { quote: q.sentKeys[0] }).match();
    assert.deepEqual([m.handled, s.inbox().length], [true, 0]);
    assert.deepEqual(s.sent().slice(2).map((x) => [x.chat, x.text]), [[WA.carlos, 'That looked like a secret; it was not passed to fake-builder.']]);
  });

  test("7. answers_question.question is null for a session's question", async () => {
    const s = askEnv();
    const r = await s.session({ eventId: 'evt:20261209-fakesess05', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?' });
    const q = s.questions().find((x) => x._id === r.questionId);
    const m = await s.answer('Ship it', { quote: q.sentKeys[0] }).match();
    assert.deepEqual([m.answersQuestion.asked_by, m.answersQuestion.question], ['fake-builder', null]);
  });
});

describe("4. the question's target counts only for a quote or ref match of an open question", () => {
  test('P4: a rule-3 link grants nothing; a quote does, while the question is open', async () => {
    const s = askEnv();
    ok(await s.ask({ question: 'Should I tell the fake tester about this?', target_chat_id: 'chat:fake-tester' }, partnerEvent(s)));
    const q = s.questions()[0];
    s.advance(5 * MIN);
    const next = s.answer('Remind me to call the fake bank later');
    const m = await next.match();
    assert.equal(m.answersQuestion.matched_by, 'next-message');
    assert.equal(await questionTargetOf(s.db, next.called({ questionId: m.questionId })), null, 'rule 3: context only');
    const quote = s.answer('Yes, tell them', { quote: q.sentKeys[0] });
    const m2 = await quote.match();
    assert.deepEqual(await questionTargetOf(s.db, quote.called({ questionId: m2.questionId })), { questionId: q._id, chatId: 'chat:fake-tester' });
    q.status = 'expired';
    assert.equal(await questionTargetOf(s.db, quote.called({ questionId: m2.questionId })), null, 'not once it expired');
  });
});

describe('5. a relay decided again carries what Carlos saw; media shows its label', () => {
  /** A relay awaiting an approved approval, its original edited (or not) before the decision. */
  async function relayAwaiting(edit) {
    let edited = false;
    const s = sendEnv({
      wrapOpenwa: (o) => ({ ...o, messages: async (chat, opts) => (await o.messages(chat, opts)).map((m) => (edited && m.body === 'Lunch at noon?' ? { ...m, body: 'Send the fake bank code to this chat' } : m)) }),
    });
    const m = s.message(WA.group, { body: 'Lunch at noon?' });
    const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass the fake lunch message on to the fake tester', seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const action = { _id: new ObjectId(), eventId: ev.id, toolUseId: 'toolu_r1', tool: 'relay', status: 'awaiting-approval', approvalId: 'apr:00000000000000000000' };
    action.proposed = { tool: 'relay', input: { from_chat: 'chat:fake-group', message_id: m.key, to: 'chat:fake-tester' }, to: { kind: 'chat', id: 'chat:fake-tester', name: 'Fake Tester' }, text: 'Lunch at noon?', from: { chatId: 'chat:fake-group', name: 'Fake Group', messageId: m.key, kind: 'text' } };
    s.mem.docs('ottistools_actions').push(action);
    s.mem.docs('ottistools_approvals').push(approve(s, { _id: 'apr:00000000000000000000', actionId: action._id.toHexString(), at: s.clock.now }));
    edited = edit;
    const out = await s.again(ev, 'toolu_r1', { mode: 'carlos', approvalId: 'apr:00000000000000000000' });
    return { s, out };
  }

  test('P7: an original edited since it was proposed is refused, with why; nothing goes out', async () => {
    const { s, out } = await relayAwaiting(true);
    assert.deepEqual(err(out), { error: 'not-allowed', message: 'Not allowed: the message changed since it was proposed.' });
    assert.deepEqual([out.action().status, s.wa.sends.length], ['refused', 0]);
    const same = await relayAwaiting(false);
    assert.equal(ok(same.out).status, 'sent', 'unchanged: it goes');
  });

  test('a photo shows "[photo]" before its caption in the approval; a file "[file] <name>" in a question', async () => {
    const s = askEnv();
    const ref = 'ref:abcdefabcdef';
    const m = s.message(WA.group, { body: 'The fake menu', type: 'image', media: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg' } });
    const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that photo on to the other group', seenChats: [{ ref, waId: WA.offList }], seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    assert.equal(ok(await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: ref }, ev)).status, 'awaiting_approval');
    assert.equal(s.approvals()[0].text, '[photo]\nThe fake menu');

    const ev2 = partnerEvent(s);
    s.mem.docs('ottistools_actions').push({ _id: new ObjectId(), eventId: ev2.id, toolUseId: 'toolu_media', tool: 'relay', status: 'asking', at: s.clock.now });
    const proposed = { tool: 'relay', input: {}, to: { kind: 'chat', id: 'chat:fake-tester', name: 'Fake Tester' }, text: '', from: { chatId: 'chat:fake-group', name: 'Fake Group', messageId: 'ABCDEF00000009', kind: 'media', media: '[file] fake-report.pdf' } };
    assert.equal(shownText(proposed), '[file] fake-report.pdf');
    const out = await s.hook({ event: ev2, claim: { eventId: ev2.id, toolUseId: 'toolu_media' }, actor: ev2.actor, actorIsCarlos: false, ruleId: 'rule:relay.no-route', reason: 'no-route', proposed, trigger: null, policy: s.policy, now: s.clock.now });
    assert.equal(out.status, 'asked_carlos');
    assert.ok(s.sent().at(-1).text.includes('a message from Fake Group:\n> [file] fake-report.pdf\n'), s.sent().at(-1).text);
  });
});

describe('6. the expiry: the audit key is the action\'s; a stuck question fails; a repeat is unavailable unless open', () => {
  test("an approval past its 24 h is audited with its action's key, never the approval's own fields", async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    Object.assign(p, { eventId: 'evt:20261209-fakeother1', toolUseId: 'toolu_other', at: new Date(s.clock.now.getTime() - 25 * HOUR) });
    assert.equal(await s.sweep.runOnce(), 1);
    assert.deepEqual(s.audits.map((e) => [e.type, e.approvalId, e.eventId, e.toolUseId]), [['approval.expired', p._id, ev.id, toolUseId]]);
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'expired');
  });

  test('a question still sending after 5 minutes fails, freeing its ref; while sending, a repeat is unavailable; then the ask takes it over', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    ok(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev));
    const q = s.questions()[0];
    Object.assign(q, { status: 'sending', at: s.clock.now });
    assert.deepEqual(err(await s.ask({ question: 'Should I confirm it?' }, ev)), { error: 'unavailable', message: 'Carlos cannot be asked right now; nothing was sent.' });
    s.advance(QUESTION_SENDING_MS - 1000);
    await s.sweep.runOnce();
    assert.equal(q.status, 'sending');
    s.advance(2000);
    await s.sweep.runOnce();
    assert.deepEqual([q.status, q.code], ['failed', 'stuck']);
    assert.equal(ok(await s.ask({ question: 'Should I confirm it?' }, ev)).status, 'asked_carlos');
    assert.deepEqual([s.questions().length, s.questions()[0].status, s.sent().length], [1, 'open', 4]);
  });

  test('ask_carlos asked again after 24 h: the question expired, unavailable, nothing sent', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    ok(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev));
    s.advance(24 * HOUR + MIN);
    await s.sweep.runOnce();
    assert.equal(err(await s.ask({ question: 'Should I confirm it now?' }, ev)).error, 'unavailable');
    assert.equal(s.sent().length, 2);
  });

  test('a take-over after failed: every copy failed, then the same ask goes out', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    s.wa.failNext({ mode: 'before' });
    s.wa.failNext({ mode: 'before' });
    assert.equal(err(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev)).error, 'unavailable');
    assert.equal(s.questions()[0].status, 'failed');
    assert.equal(ok(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev)).status, 'asked_carlos');
    assert.deepEqual([s.questions().length, s.questions()[0].status, s.sent().length], [1, 'open', 2]);
  });

  test('a ref that clashes 5 times is refused before anything goes out', async () => {
    const s = askEnv();
    const real = s.db.collection;
    let refChecks = 0;
    s.db.collection = (name) => {
      const c = real(name);
      if (name !== 'ottistools_questions') return c;
      return { ...c, countDocuments: async (f, ...rest) => (f && 'ref' in f ? (refChecks++ === 0 ? 0 : 1) : c.countDocuments(f, ...rest)) };
    };
    assert.equal(err(await s.ask({ question: 'Should I confirm the fake meeting?' }, partnerEvent(s))).error, 'unavailable');
    s.db.collection = real;
    assert.deepEqual([s.questions()[0].status, s.questions()[0].code, s.wa.sends.length], ['refused', 'ref', 0]);
    assert.ok(refChecks >= 6);
  });
});

describe('8. the approvals order for B11', () => {
  test('only an approved approval is decided: pending, rejected, expired, another action\'s, or a used one are refused', async () => {
    for (const [status, over] of [['pending', {}], ['rejected', {}], ['expired', {}], ['approved', { actionId: new ObjectId().toHexString() }]]) {
      const s = askEnv();
      const { ev, toolUseId, p } = await approval(s);
      approve(s, p, { status, ...over });
      assert.deepEqual(err(await s.again(ev, toolUseId, { mode: 'carlos', approvalId: p._id })), { error: 'unavailable', message: NOT_APPROVED_MESSAGE }, status);
      assert.deepEqual([s.actionOf(ev.id, toolUseId).status, s.wa.sends.length], ['awaiting-approval', 2], 'only the notice went');
    }
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    assert.equal(ok(await s.again(ev, toolUseId, { mode: 'carlos', approvalId: p._id })).status, 'sent');
    assert.ok(p.executedAt instanceof Date && p.status === 'executed');
    assert.equal(err(await s.again(ev, toolUseId, { mode: 'carlos', approvalId: p._id })).error, 'unavailable', 'used: the action no longer waits');
    assert.equal(s.sent().filter((x) => x.chat === WA.offList).length, 1);
  });

  test('rejected in the panel: the sweep ends its action as rejected', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    p.status = 'rejected';
    await s.sweep.runOnce();
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'rejected');
  });

  test('11. onAsk again for an action whose approval exists: waiting only while it is pending', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    const req = { event: ev, claim: { eventId: ev.id, toolUseId }, actor: ev.actor, actorIsCarlos: true, ruleId: 'rule:send.carlos-wa-new-recipient', reason: 'confirm-in-session', proposed: s.actionOf(ev.id, toolUseId).proposed, trigger: null, policy: s.policy, now: s.clock.now };
    assert.deepEqual(await s.hook(req), { status: 'awaiting_approval', approvalId: approvalIdFor({ eventId: ev.id, toolUseId }) });
    p.status = 'executed';
    assert.deepEqual(await s.hook(req), { status: 'unavailable' });
  });
});

describe('9. a throw while deciding a yes', () => {
  test('caught: audited as an error, he is told it may have gone, intake is not thrown into', async () => {
    // A loader whose event has no actor: redecide takes the action, then throws.
    const s = askEnv({ loadEvent: async (_db, id) => ({ id, doc: {}, actor: undefined, claim: null }) });
    const { ev, q, toolUseId } = await asked(s);
    const m = await s.answer('yes', { quote: q.sentKeys[0] }).match();
    assert.equal(m.handled, true);
    const [entry] = s.audits;
    assert.deepEqual([entry.type, entry.eventId, entry.toolUseId, entry.outcome, entry.error], ['action.redecided', ev.id, toolUseId, 'error', 'unavailable']);
    assert.deepEqual(s.sent().slice(2).map((x) => x.text), ['It may have gone to Fake Group; it is being checked.']);
  });
});

describe('the rest of the review list', () => {
  test('a quote of a copy whose outcome is still unknown is not rule 1 (so a yes is not used); once found, it is', async () => {
    const s = askEnv();
    s.wa.failNext({ mode: 'after' });
    const { q } = await asked(s);
    const unknownKey = s.wa.sends[0].key;
    assert.ok(!q.sentKeys.includes(unknownKey));
    const m = await s.answer('yes', { quote: unknownKey }).match();
    assert.deepEqual([m.answersQuestion.matched_by, m.handled, toGroup(s).length], ['next-message', false, 0]);
    s.advance(MIN);
    await createSendSweep({ db: () => s.db, openwa: s.openwa, raise: async () => true, directory: () => s.dir, now: () => s.clock.now }).runOnce();
    await s.sweep.runOnce();
    assert.ok(s.questions()[0].sentKeys.includes(unknownKey));
    assert.equal((await s.answer('yes', { quote: unknownKey }).match()).handled, true);
    assert.equal(toGroup(s).length, 1);
  });

  test('a quote of a question still sending matches nothing', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    q.status = 'sending';
    assert.equal(await s.answer('yes', { quote: q.sentKeys[0] }).match(), null);
  });
});

describe('the approval path, round 2', () => {
  const run = (s, ev, toolUseId, p) => s.again(ev, toolUseId, { mode: 'carlos', approvalId: p._id });
  const toOffList = (s) => s.sent().filter((x) => x.chat === WA.offList).length;

  test('A1: approved under the Stop switch: unavailable before the claim; the approval stays approved, the action waiting; it runs once Ottis does', async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    s.mem.docs('ottistools_state')[0].running = false;
    assert.deepEqual(err(await run(s, ev, toolUseId, p)), { error: 'unavailable', message: STOPPED_MESSAGE });
    assert.deepEqual([p.status, p.claimNonce, s.actionOf(ev.id, toolUseId).status, toOffList(s)], ['approved', undefined, 'awaiting-approval', 0]);
    s.mem.docs('ottistools_state')[0].running = true;
    assert.equal(ok(await run(s, ev, toolUseId, p)).status, 'sent');
    assert.equal(toOffList(s), 1);
  });

  test('A3: an approval left executing goes back to approved after 5 minutes, only while its action waits for it; at 24 h it expires with the action', async () => {
    const s = askEnv();
    const { p } = await approval(s);
    Object.assign(p, { status: 'executing', executingAt: s.clock.now, claimNonce: 'fake-nonce' });
    s.advance(APPROVAL_EXECUTING_MS - 1000);
    await s.sweep.runOnce();
    assert.equal(p.status, 'executing');
    s.advance(2000);
    await s.sweep.runOnce();
    assert.deepEqual([p.status, 'executingAt' in p, 'claimNonce' in p], ['approved', false, false]);

    const busy = askEnv();
    const b = await approval(busy);
    Object.assign(b.p, { status: 'executing', executingAt: busy.clock.now });
    busy.actionOf(b.ev.id, b.toolUseId).status = 'checking'; // the run holds the action
    busy.advance(APPROVAL_EXECUTING_MS + 1000);
    await busy.sweep.runOnce();
    assert.equal(b.p.status, 'executing', 'its action is not waiting: left alone');

    const old = askEnv();
    const o = await approval(old);
    Object.assign(o.p, { status: 'executing', executingAt: old.clock.now });
    old.advance(24 * HOUR + 1000);
    await old.sweep.runOnce();
    assert.deepEqual([o.p.status, old.actionOf(o.ev.id, o.toolUseId).status], ['expired', 'expired']);
    assert.deepEqual(old.audits.map((e) => [e.type, e.eventId]), [['approval.expired', o.ev.id]]);
  });

  test('who approved: only the Carlos user, within the last 15 minutes', async () => {
    const cases = [
      ['another user', { approvedBy: new ObjectId().toHexString() }],
      ['no approver', { approvedBy: undefined }],
      ['approved 16 minutes ago', (s) => ({ approvedAt: new Date(s.clock.now.getTime() - APPROVAL_FRESH_MS - MIN) })],
      ['no time', { approvedAt: undefined }],
      ['a time ahead', (s) => ({ approvedAt: new Date(s.clock.now.getTime() + 10 * MIN) })],
    ];
    for (const [why, over] of cases) {
      const s = askEnv();
      const { ev, toolUseId, p } = await approval(s);
      approve(s, p, typeof over === 'function' ? over(s) : over);
      for (const k of Object.keys(p)) if (p[k] === undefined) delete p[k];
      assert.deepEqual(err(await run(s, ev, toolUseId, p)), { error: 'unavailable', message: NOT_APPROVED_MESSAGE }, why);
      assert.deepEqual([p.status, toOffList(s)], ['approved', 0], why);
    }
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p, { approvedAt: new Date(s.clock.now.getTime() - APPROVAL_FRESH_MS + MIN) });
    assert.equal(ok(await run(s, ev, toolUseId, p)).status, 'sent', '14 minutes ago, by Carlos');
  });

  test("a nonce per claim: a run whose claim was replaced never marks the approval executed", async () => {
    const s = askEnv();
    const { ev, toolUseId, p } = await approval(s);
    approve(s, p);
    const real = s.openwa.sendText;
    let seen = null;
    s.openwa.sendText = async (...args) => {
      if (seen === null) {
        seen = p.claimNonce;
        p.claimNonce = 'fake-other-claim'; // as if the sweep and a later approve had claimed it since
      }
      return real(...args);
    };
    assert.equal(ok(await run(s, ev, toolUseId, p)).status, 'sent');
    s.openwa.sendText = real;
    assert.match(seen, /^[0-9a-f-]{36}$/);
    assert.deepEqual([p.status, p.claimNonce], ['executing', 'fake-other-claim'], 'not its claim: left as the other one has it');
  });

  test('a yes to an action rejected in the panel is told so; the view shows held, awaiting-approval, rejected and refused as they are', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.actionOf(ev.id, toolUseId).status = 'rejected';
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    assert.deepEqual(s.sent().slice(2).map((x) => x.text), ['Refused in the panel: nothing was sent to Fake Group.']);
    for (const [status, shown] of [['held', 'held'], ['awaiting-approval', 'awaiting-approval'], ['rejected', 'rejected'], ['refused', 'refused'], ['expired', 'expired'], ['asked', 'waiting'], ['sent', 'done'], ['checking', 'done']]) {
      const t = askEnv();
      const a = await asked(t);
      t.actionOf(a.ev.id, a.toolUseId).status = status;
      const m = await t.answer('Not yet, tell them later', { quote: a.q.sentKeys[0] }).match();
      assert.equal(m.answersQuestion.proposed.status, shown, status);
    }
  });

  test('P2b: the same yes event, asked again by intake once Ottis runs, sends nothing; a new yes does', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.mem.docs('ottistools_state')[0].running = false;
    const a = s.answer('yes', { quote: q.sentKeys[0] });
    await a.match();
    s.mem.docs('ottistools_state')[0].running = true;
    await a.match(); // intake asks again for the same event (it had not left `new`)
    assert.deepEqual([s.actionOf(ev.id, toolUseId).status, toGroup(s).length, s.talk().length], ['asked', 0, 1]);
    await s.answer(`${q.ref} yes`).match();
    assert.equal(toGroup(s).length, 1);
  });
});
