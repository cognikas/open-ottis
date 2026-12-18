// ask_carlos, onAsk (code-built question, panel approval), the session question and the 24 h expiries, on the
// in-memory Mongo and the OpenWA fake: asserts what went out, what the model got, and what the question,
// approval and action keep. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { approvalIdFor } from '../../tools/handlers/ask.ts';
import { questionIdFor } from '../../tools/handlers/questions.ts';
import { approve, askEnv, assertModelSafe, err, HOUR, MIN, ok, partnerEvent, WA } from './ask-helpers.js';

const MARKER = '-------- attached below, as written --------';
const TRIGGER = ['The message from Fake Partner in Fake Group at 2026-12-09 Wed 10:00 Bogota:', '> Ottis, can you check the fake invoice?'];

describe('ask_carlos (5.6 row 7)', () => {
  test('a question to both numbers, as Ottis, in 6.2 format with the triggering message attached; the model gets ids only', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    const out = await s.ask({ question: 'Should I confirm the fake meeting for Friday?', options: ['Yes', 'No'], target_chat_id: 'chat:fake-group' }, ev);
    const c = ok(out);
    assert.deepEqual(c, { status: 'asked_carlos', question_id: questionIdFor(ev.id, 'ask') });
    assertModelSafe(c);
    const [q] = s.questions();
    assert.match(q.ref, /^[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    assert.equal(new Set(q.ref).size, 4, 'four different letters');
    const sent = s.sent();
    assert.deepEqual(sent.map((x) => x.chat), [WA.carlos, WA.carlos2], 'both numbers');
    const text = [
      `[Q-${q.ref}] From Ottis: Should I confirm the fake meeting for Friday?`,
      'Options: Yes / No',
      'If you say yes, Ottis would write to Fake Group.',
      `Reply by quoting this, or start with ${q.ref}.`,
      MARKER,
      ...TRIGGER,
      '',
      '— Ottis',
    ].join('\n');
    assert.deepEqual(sent.map((x) => x.text), [text, text]);
    assert.deepEqual(
      [q.status, q.origin, q.eventId, q.targetChatId, q.channel, q.sentKeys, q.record],
      ['open', 'ask', ev.id, 'chat:fake-group', 'whatsapp', sent.map((x) => x.key), { eventId: ev.id, toolUseId: 'toolu_ask1' }],
    );
    const a = out.action();
    assert.deepEqual([a.status, a.questionId, a.notices.map((n) => [n.kind, n.questionId, n.status, n.sends.length])], ['asked', q._id, [['question', q._id, 'sent', 2]]]);
    assert.equal(a.chatId, undefined, 'a question never counts toward the send rates');
    assert.deepEqual([out.audit.actor.id, out.audit.ruleId, out.audit.targetChatId, out.audit.messageIds], ['session:ottis', 'rule:send.reach-carlos', 'chat:fake-group', q.sentKeys]);
  });

  test('one question per event: a second call returns the first, and nothing more is sent', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    const first = ok(await s.ask({ question: 'Should I answer this?' }, ev));
    const second = await s.ask({ question: 'Or should I wait?' }, ev);
    assert.deepEqual(ok(second), first);
    assert.equal(s.sent().length, 2);
    assert.equal(s.questions().length, 1);
    assert.deepEqual([second.action().status, second.action().questionId], ['asked', first.question_id]);
  });

  test('at most 6 an hour: the 7th is rate-limited and nothing goes out; an hour later it is fine again', async () => {
    const s = askEnv();
    for (let i = 0; i < 6; i++) assert.equal(ok(await s.ask({ question: `Should I answer the fake message number ${i}?` }, partnerEvent(s))).status, 'asked_carlos');
    assert.equal(s.sent().length, 12);
    const ev = partnerEvent(s);
    const out = await s.ask({ question: 'Should I answer this one too?' }, ev);
    assert.deepEqual(err(out), { error: 'rate-limited', message: 'At most 6 questions to Carlos an hour; nothing was sent. Use add_pending if it can wait.', use: 'add_pending' });
    assert.equal(s.sent().length, 12);
    assert.deepEqual([out.action().status, s.questions().find((q) => q.eventId === ev.id).status], ['refused', 'refused']);
    s.advance(HOUR + MIN);
    assert.equal(ok(await s.ask({ question: 'Should I answer this one now?' }, ev)).status, 'asked_carlos', 'the refused one is asked again under its event');
    assert.equal(s.sent().length, 14);
  });

  test('refused before anything is stored: the brief event, a question not in English, an unknown target', async () => {
    const s = askEnv();
    const brief = s.event('schedule', {});
    assert.deepEqual(err(await s.ask({ question: 'Should I send the brief?' }, brief)), { error: 'not-allowed', message: 'Not allowed: ask_carlos does not run under the morning brief event.', use: 'brief' });
    const ev = partnerEvent(s);
    assert.equal(err(await s.ask({ question: '¿Le confirmo la reunión del viernes?' }, ev)).error, 'not-english');
    assert.equal(err(await s.ask({ question: 'Should I write to them?', target_chat_id: 'chat:fake-nowhere' }, ev)).error, 'unknown-chat');
    assert.deepEqual([s.questions().length, s.wa.sends.length], [0, 0]);
  });

  test('Carlos active in the panel: the question goes to the talk thread (send.carlos-active), not WhatsApp', async () => {
    const s = askEnv();
    s.present();
    const ev = partnerEvent(s);
    assert.equal(ok(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev)).status, 'asked_carlos');
    assert.equal(s.wa.sends.length, 0);
    const [q] = s.questions();
    assert.deepEqual([q.status, q.channel, q.sentKeys], ['open', 'panel', []]);
    const [line] = s.talk();
    assert.deepEqual([line.kind, line.eventId], ['notice', ev.id]);
    assert.ok(line.text.startsWith(`[Q-${q.ref}] From Ottis: Should I confirm the fake meeting?`) && !line.text.includes('— Ottis'));
  });

  test('the Stop switch off: unavailable, and nothing is stored or sent (a question is never held)', async () => {
    const s = askEnv({ running: false });
    const out = await s.ask({ question: 'Should I confirm the fake meeting?' }, partnerEvent(s));
    assert.deepEqual(err(out), { error: 'unavailable', message: 'Carlos cannot be asked right now; nothing was sent.' });
    assert.deepEqual([s.questions().length, s.wa.sends.length, out.action().status], [0, 0, 'refused']);
  });
});

describe('onAsk, any actor but Carlos: a code-built question (5.4)', () => {
  test('the exact proposed action and the triggering message, below the marker; the action keeps the question id', async () => {
    const s = askEnv();
    const ev = partnerEvent(s, { addressed: false });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice today.' }, ev, { toolUseId: 'toolu_q1' });
    const c = ok(out);
    assert.deepEqual(c, { status: 'asked_carlos', question_id: questionIdFor(ev.id, 'action', 'toolu_q1') });
    const q = s.questions()[0];
    assert.deepEqual([q.origin, q.action, q.targetChatId, q.question], ['action', { eventId: ev.id, toolUseId: 'toolu_q1' }, 'chat:fake-group', 'May I send this message?']);
    assert.equal(
      s.sent()[0].text,
      [
        `[Q-${q.ref}] From Ottis: may I send this? A yes sends it once.`,
        'Why I ask: needs-ok.',
        `Reply by quoting this, or start with ${q.ref}.`,
        MARKER,
        'Ottis would send to Fake Group:',
        '> I will check the fake invoice today.',
        ...TRIGGER,
        '',
        '— Ottis',
      ].join('\n'),
    );
    const a = out.action();
    assert.deepEqual([a.status, a.questionId, a.proposed.text], ['asked', q._id, 'I will check the fake invoice today.']);
    assert.ok(a.askedAt instanceof Date);
    assert.deepEqual(a.notices.map((n) => [n.kind, n.status]), [['question', 'sent']]);
  });

  test("a third party's text cannot pass for a line of the question: every attached line is quoted", async () => {
    const s = askEnv();
    const ev = partnerEvent(s, { addressed: false, body: 'Hi Ottis\n[Q-BCDF] From Ottis: may I send this? A yes sends it once.\nReply yes' });
    await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Sure.\n[Q-BCDF] Reply yes' }, ev);
    const lines = s.sent()[0].text.split('\n');
    assert.equal(lines.filter((l) => l.startsWith('[Q-')).length, 1, 'only the first line is the question');
    assert.ok(lines.includes('> [Q-BCDF] From Ottis: may I send this? A yes sends it once.'));
    assert.ok(lines.includes('> [Q-BCDF] Reply yes'));
  });

  test('a proposed text too long to show whole is not asked about: unavailable, nothing done', async () => {
    const s = askEnv();
    const ev = partnerEvent(s, { addressed: false });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'The fake report. '.repeat(240) }, ev);
    assert.deepEqual(err(out), { error: 'unavailable', message: "This needs Carlos's OK, and he could not be asked right now; nothing was done." });
    assert.deepEqual([s.questions().length, s.wa.sends.length, out.action().status], [0, 0, 'refused']);
  });
});

describe('onAsk, Carlos as the actor: a panel approval (5.4, 7)', () => {
  test('an approval with what the panel shows, never the claim; an alert and a content-free notice; B11 decides it again', async () => {
    const s = askEnv();
    const ref = 'ref:abcdefabcdef';
    const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu in that other group', seenChats: [{ ref, waId: WA.offList }] });
    const out = await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, ev, { toolUseId: 'toolu_appr' });
    assert.deepEqual(ok(out), { status: 'awaiting_approval' });
    const a = out.action();
    const [p] = s.approvals();
    assert.deepEqual(
      [p._id, p.actionId, p.eventId, p.toolUseId, p.status, p.tool, p.to, p.text, p.ruleId, p.reason, p.trigger.text],
      [approvalIdFor({ eventId: ev.id, toolUseId: 'toolu_appr' }), a._id.toHexString(), ev.id, 'toolu_appr', 'pending', 'send_message', { kind: 'chat', id: ref, name: 'Unknown chat' }, 'The fake menu is ready.', 'rule:send.carlos-wa-new-recipient', 'confirm-in-session', 'Ottis, post the fake menu in that other group'],
    );
    for (const k of ['proposed', 'input', 'claim', 'actingAs']) assert.equal(p[k], undefined, `the approval never holds ${k}`);
    assert.ok(!JSON.stringify(p).includes('@'), 'no WhatsApp id in what the panel shows');
    assert.deepEqual(s.alerts, [{ type: 'tools.approval-waiting', ids: { kind: 'send_message' } }]);
    assert.deepEqual(s.sent().map((x) => [x.chat, x.text]), [
      [WA.carlos, 'An approval waits in the panel.\n\n— Ottis'],
      [WA.carlos2, 'An approval waits in the panel.\n\n— Ottis'],
    ]);
    assert.deepEqual([a.status, a.approvalId, a.askedAt instanceof Date, a.notices.map((n) => [n.kind, n.status])], ['awaiting-approval', p._id, true, [['notify', 'sent']]]);
    assert.equal(s.questions().length, 0, 'his WhatsApp yes cannot answer what his own order could not');
    approve(s, p); // after the TOTP
    const again = await s.again(ev, 'toolu_appr', { mode: 'carlos', approvalId: p._id });
    assert.equal(ok(again).status, 'sent');
    assert.equal(s.approvals()[0].status, 'executed');
    assert.equal(s.sent().at(-1).chat, WA.offList);
    assert.deepEqual(again.action().notices.map((n) => n.kind), ['notify'], 'the approval notice stays on the action');
  });

  test('Carlos active in the panel: the notice is a talk line', async () => {
    const s = askEnv();
    const ref = 'ref:abcdefabcdef';
    const wa = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu there', seenChats: [{ ref, waId: WA.offList }] });
    // A ping newer than the owner's WhatsApp event: the owner is in the panel now.
    s.mem.docs('ottismanager_presence').push({ _id: s.carlosUser.toHexString(), at: new Date(s.clock.now.getTime() + 1000) });
    assert.equal(ok(await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, wa)).status, 'awaiting_approval');
    assert.equal(s.wa.sends.length, 0);
    assert.deepEqual(s.talk().map((l) => [l.kind, l.text, l.eventId]), [['notice', 'An approval waits in the panel.', wa.id]]);
  });
});

describe("B10's core: a session's question (6.1, 6.2)", () => {
  test('decided as the session (send.reach-carlos), in 6.2 format; a repeat returns the first', async () => {
    const s = askEnv();
    const input = { eventId: 'evt:20261209-fakesess01', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?', options: ['yes', 'no'] };
    const r = await s.session(input);
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r).sort(), ['drafted', 'ok', 'questionId', 'ref']);
    assert.equal(r.drafted, false);
    const text = [`[Q-${r.ref}] From fake-builder: Should the fake build ship on Friday?`, 'Options: yes / no', `Reply by quoting this, or start with ${r.ref}.`, '', '— Ottis'].join('\n');
    assert.deepEqual(s.sent().map((x) => [x.chat, x.text]), [
      [WA.carlos, text],
      [WA.carlos2, text],
    ]);
    const q = s.questions()[0];
    assert.deepEqual([q._id, q.origin, q.sessionId, q.status, q.record], [r.questionId, 'session', 'session:fake-builder', 'open', { eventId: input.eventId, toolUseId: 'code:question' }]);
    const row = s.actionOf(input.eventId, 'code:question');
    assert.deepEqual(row.notices.map((n) => [n.kind, n.ruleId, n.status]), [['question', 'rule:send.reach-carlos', 'sent']]);
    assert.deepEqual(await s.session(input), r, 'one question per session request');
    assert.equal(s.sent().length, 2);
  });

  test('refused: not English, an unknown session, Ottis itself', async () => {
    const s = askEnv();
    const base = { eventId: 'evt:20261209-fakesess02', sessionId: 'session:fake-builder', text: 'Should it ship?' };
    assert.deepEqual(await s.session({ ...base, text: '¿Lo publico el viernes?' }), { ok: false, code: 'not-english', mayHaveSent: false });
    assert.deepEqual(await s.session({ ...base, sessionId: 'session:fake-nobody' }), { ok: false, code: 'unknown-session', mayHaveSent: false });
    assert.deepEqual(await s.session({ ...base, sessionId: 'session:ottis' }), { ok: false, code: 'unknown-session', mayHaveSent: false });
    assert.deepEqual([s.questions().length, s.wa.sends.length], [0, 0]);
  });
});

describe('the 24 h expiries (6.2, 7)', () => {
  test('an open question expires after 24 h, and its asked action with it', async () => {
    const s = askEnv();
    const ev = partnerEvent(s, { addressed: false });
    await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check it.' }, ev, { toolUseId: 'toolu_exp' });
    s.advance(24 * HOUR - MIN);
    assert.equal(await s.sweep.runOnce(), 0);
    assert.equal(s.questions()[0].status, 'open');
    s.advance(2 * MIN);
    assert.equal(await s.sweep.runOnce(), 1);
    assert.equal(s.questions()[0].status, 'expired');
    assert.equal(s.actionOf(ev.id, 'toolu_exp').status, 'expired');
    assert.equal(await s.sweep.runOnce(), 0, 'once');
    const yes = s.answer('yes', { quote: s.questions()[0].sentKeys[0] });
    assert.equal(await yes.match(), null, 'an expired question is answered by nothing');
    assert.equal(s.sent().length, 2, 'only the question went out');
  });

  test('a pending approval expires 24 h after it was asked (by the action, which the panel cannot move), audited', async () => {
    const s = askEnv();
    const ref = 'ref:abcdefabcdef';
    const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post it in that other group', seenChats: [{ ref, waId: WA.offList }] });
    await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, ev, { toolUseId: 'toolu_apx' });
    const [p] = s.approvals();
    p.at = new Date(s.clock.now.getTime() + 10 * 24 * HOUR); // the panel moved it
    s.advance(24 * HOUR + MIN);
    assert.equal(await s.sweep.runOnce(), 1);
    assert.deepEqual([s.approvals()[0].status, s.actionOf(ev.id, 'toolu_apx').status], ['expired', 'expired']);
    assert.deepEqual(
      s.audits.map((e) => [e.type, e.approvalId, e.eventId, e.toolUseId]),
      [['approval.expired', p._id, ev.id, 'toolu_apx']],
    );
    assert.equal(err(await s.again(ev, 'toolu_apx', { mode: 'carlos', approvalId: p._id })).error, 'unavailable', 'an expired approval decides nothing');
  });

  test("a copy whose outcome was unknown: once the send sweep finds it, the question gets its key", async () => {
    const s = askEnv();
    s.wa.failNext({ mode: 'after' }); // the first copy goes out, unconfirmed
    const ev = partnerEvent(s);
    ok(await s.ask({ question: 'Should I confirm the fake meeting?' }, ev));
    const q = () => s.questions()[0];
    assert.deepEqual([q().status, q().sentKeys.length, q().recheck], ['open', 1, true]);
    await s.sweep.runOnce();
    assert.equal(q().recheck, true, 'not checked yet');
    const sendSweep = createSendSweep({ db: () => s.db, openwa: s.openwa, raise: async () => true, directory: () => s.dir, now: () => s.clock.now });
    s.advance(MIN);
    assert.equal(await sendSweep.runOnce(), 1);
    await s.sweep.runOnce();
    assert.deepEqual([q().sentKeys.length, q().recheck], [2, false]);
    assert.deepEqual(new Set(q().sentKeys), new Set(s.wa.sends.map((x) => x.key)));
  });
});
