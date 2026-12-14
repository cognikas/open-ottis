// The owner's answers to questions at intake (matchQuestion), on the in-memory Mongo and the OpenWA fake: each
// match rule and their order, session answers, a bare yes (one yes = one action), a deny or hold, a rule-3 "ok",
// answers_question, and the question's target named once. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isAnswersQuestion, isView } from '../../tools/events/view.ts';
import { isBareYes, refAtStart } from '../../tools/handlers/questions.ts';
import { askEnv, assertModelSafe, err, MIN, ok, partnerEvent, sendPolicyDocs, WA } from './ask-helpers.js';

/** A code-built question about a send to the fake group (send.needs-ok), and the question as stored. */
async function asked(s, { text = 'I will check the fake invoice.', toolUseId = 'toolu_q1' } = {}) {
  const ev = partnerEvent(s, { addressed: false });
  const out = await s.call('send_message', { chat_id: 'chat:fake-group', text }, ev, { toolUseId });
  const q = s.questions().find((x) => x._id === ok(out).question_id);
  return { ev, q, toolUseId };
}
const toGroup = (s) => s.sent().filter((x) => x.chat === WA.group);

describe('the match rules (6.2), in order', () => {
  test('rule 1: a quote of one of its copies', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    const m = await s.answer('Sure', { quote: q.sentKeys[1], from: WA.carlos2 }).match();
    assert.deepEqual([m.questionId, m.handled, m.answersQuestion.matched_by], [q._id, false, 'quote']);
  });

  test('rule 2: its ref at the start, in any case, with or without Q-', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    for (const text of [`${q.ref} tell them later`, `${q.ref.toLowerCase()}: later`, `[Q-${q.ref}] later`, `q-${q.ref} later`]) {
      const m = await s.answer(text).match();
      assert.deepEqual([m?.questionId, m?.answersQuestion.matched_by], [q._id, 'ref'], text);
    }
    assert.equal(await s.answer(`${q.ref}X later`).match(), null, 'the ref must end there');
  });

  test('rule 3: his next message within 30 minutes while exactly one question waits; not otherwise', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    s.advance(29 * MIN);
    const m = await s.answer('Tell them next week').match();
    assert.deepEqual([m.questionId, m.answersQuestion.matched_by], [q._id, 'next-message']);
    assert.equal(await s.answer('And thanks').match(), null, 'his answer came in between: not his next message');

    // Exactly one open question, answered or not.
    const answered = askEnv();
    const one = await asked(answered);
    answered.questions()[0].answeredAt = answered.clock.now;
    answered.advance(MIN);
    assert.equal((await answered.answer('Tell them next week').match())?.questionId, one.q._id, 'answered before (in the panel): still his next message');

    const late = askEnv();
    await asked(late);
    late.advance(31 * MIN);
    assert.equal(await late.answer('Tell them next week').match(), null, 'after 30 minutes');

    const two = askEnv();
    await asked(two);
    await asked(two, { toolUseId: 'toolu_q2', text: 'And the fake receipt too.' });
    assert.equal(await two.answer('Tell them next week').match(), null, 'two questions wait');

    const between = askEnv();
    await asked(between);
    between.advance(MIN);
    between.answer('Something else first'); // his message, not matched by anything
    between.advance(MIN);
    assert.equal(await between.answer('Tell them next week').match(), null, 'not his next message');
  });

  test('the order: a quote beats a ref; a ref beats the next message', async () => {
    const s = askEnv();
    const a = await asked(s);
    const b = await asked(s, { toolUseId: 'toolu_q2', text: 'And the fake receipt too.' });
    const m = await s.answer(`${b.q.ref} later`, { quote: a.q.sentKeys[0] }).match();
    assert.deepEqual([m.questionId, m.answersQuestion.matched_by], [a.q._id, 'quote']);
    const s2 = askEnv();
    const only = await asked(s2);
    await asked(s2, { toolUseId: 'toolu_q2', text: 'And the fake receipt too.' });
    const m2 = await s2.answer(`${only.q.ref} later`).match();
    assert.deepEqual([m2.questionId, m2.answersQuestion.matched_by], [only.q._id, 'ref']);
  });

  test('only his own chats and the talk page answer: the same words in a group, or from someone else, do not', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    assert.equal(await s.answer(`${q.ref} yes`, { from: WA.carlos, chat: WA.group }).match(), null, 'Carlos in a group');
    assert.equal(toGroup(s).length, 0);
    const talk = await s.answer(`${q.ref} later`, { talk: true }).match();
    assert.deepEqual([talk.questionId, talk.answersQuestion.matched_by], [q._id, 'ref']);
  });

  test('refs are four different consonants; a bare yes ignores case and the punctuation around it', () => {
    assert.equal(refAtStart('OKAY then'), null);
    assert.equal(refAtStart('HMMM'), null);
    assert.equal(refAtStart('KTRW yes'), 'KTRW');
    for (const y of ['yes', 'Y', 'Sí.', 'si', 'OK!', 'dale', '1', ' ¡Sí! ']) assert.equal(isBareYes(y), true, y);
    for (const n of ['yes please', 'okay', 'no', 'ok, but later', '11']) assert.equal(isBareYes(n), false, n);
  });
});

describe("a session's question: the answer goes to its inbox (6.2)", () => {
  async function sessionQuestion(s) {
    const r = await s.session({ eventId: 'evt:20261209-fakesess01', sessionId: 'session:fake-builder', text: 'Should the fake build ship on Friday?' });
    assert.equal(r.ok, true);
    return s.questions().find((q) => q._id === r.questionId);
  }

  test('an inbox item with his text verbatim and his trust; handled; "Passed to" in the chat he wrote from', async () => {
    const s = askEnv();
    const q = await sessionQuestion(s);
    const a = s.answer('Ship it on Friday, call me if 3 tests fail.', { quote: q.sentKeys[1], from: WA.carlos2 });
    const m = await a.match();
    assert.deepEqual([m.questionId, m.handled], [q._id, true]);
    const [item] = s.inbox();
    assert.deepEqual(
      [item.sessionId, item.kind, item.text, item.from, item.questionId, item.ref, item.eventId, item.readAt],
      ['session:fake-builder', 'reply', 'Ship it on Friday, call me if 3 tests fail.', { kind: 'carlos-whatsapp' }, q._id, q.ref, a.id, null],
    );
    assert.equal(item.expiresAt.getTime() - item.at.getTime(), 14 * 24 * 60 * MIN);
    const replies = s.sent().slice(2);
    assert.deepEqual(replies.map((x) => [x.chat, x.text]), [[WA.carlos2, 'Passed to fake-builder.']], 'only where he wrote, as is');
    await a.match();
    assert.deepEqual([s.inbox().length, s.sent().length], [1, 3], 'intake asking again changes nothing');
    const follow = await s.answer('One more thing for it', { quote: q.sentKeys[0] }).match();
    assert.equal(follow.handled, true, 'the question stays open for follow-ups that quote it');
    assert.equal(s.inbox().length, 2);
  });

  test('from the talk page: the item says carlos-session, and "Passed to" is a talk line', async () => {
    const s = askEnv();
    const q = await sessionQuestion(s);
    const m = await s.answer(`${q.ref} ship it`, { talk: true }).match();
    assert.equal(m.handled, true);
    assert.deepEqual([s.inbox()[0].text, s.inbox()[0].from], [`${q.ref} ship it`, { kind: 'carlos-session' }]);
    assert.deepEqual(s.talk().map((l) => [l.kind, l.text]), [['notice', 'Passed to fake-builder.']]);
    assert.equal(s.sent().length, 2, 'nothing more on WhatsApp');
  });
});

describe('a bare yes to a code-built question (6.2)', () => {
  test('by a quote: the one action is decided again as Carlos and goes out once; handled; audited', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    const a = s.answer('yes', { quote: q.sentKeys[0] });
    const m = await a.match();
    assert.deepEqual([m.questionId, m.handled], [q._id, true]);
    assert.deepEqual(toGroup(s).map((x) => x.text), ['I will check the fake invoice.']);
    // The confirmation to the owner, then nothing else.
    assert.deepEqual(s.sent().slice(3).map((x) => [x.chat, x.text]), [
      [WA.carlos, 'Sent to Fake Group: I will check the fake invoice.\n\n— Ottis'],
      [WA.carlos2, 'Sent to Fake Group: I will check the fake invoice.\n\n— Ottis'],
    ]);
    const action = s.actionOf(ev.id, toolUseId);
    assert.deepEqual([action.status, action.notices.map((n) => n.kind)], ['sent', ['question', 'confirm']], 'the question copies stay on record');
    const [entry] = s.audits;
    assert.deepEqual(
      [entry.type, entry.eventId, entry.toolUseId, entry.by, entry.refId, entry.answerEventId, entry.actor.trust, entry.verdict, entry.ruleId, entry.outcome, entry.messageIds],
      ['action.redecided', ev.id, toolUseId, 'question', q._id, a.id, 'carlos-whatsapp', 'allow', 'rule:send.carlos-whatsapp', 'ok', [toGroup(s)[0].key]],
    );
    await a.match();
    assert.equal(toGroup(s).length, 1, 'intake asking again for the same yes does nothing more');
    assert.equal(s.sent().length, 5);
  });

  test('by its ref: "KTRW yes" and "[Q-KTRW] ok!" execute it', async () => {
    for (const make of [(r) => `${r} yes`, (r) => `[Q-${r}] ok!`]) {
      const s = askEnv();
      const { q } = await asked(s);
      assert.equal((await s.answer(make(q.ref)).match()).handled, true);
      assert.equal(toGroup(s).length, 1, make(q.ref));
    }
  });

  test('while it is decided again the action says where it waited (checkingFrom, checkingNotices); both go after', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    // The Stop switch is read during the decision, after the take: the action as it is then.
    const real = s.db.collection;
    const during = [];
    s.db.collection = (name) => {
      const c = real(name);
      if (name !== 'ottistools_state') return c;
      return { ...c, findOne: async (...args) => (during.push({ ...s.actionOf(ev.id, toolUseId) }), c.findOne(...args)) };
    };
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    s.db.collection = real;
    const checking = during.find((a) => a.status === 'checking');
    assert.deepEqual([checking?.checkingFrom, checking?.checkingNotices], ['asked', 1], 'one notice held: the question');
    const a = s.actionOf(ev.id, toolUseId);
    assert.deepEqual([a.status, 'checkingFrom' in a, 'checkingNotices' in a], ['sent', false, false]);
  });

  test('back to waiting (a failure before anything went out): checkingFrom goes too', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.mem.fail.add('ottismanager_presence'); // a fact read throws before the send
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    s.mem.fail.delete('ottismanager_presence');
    const a = s.actionOf(ev.id, toolUseId);
    assert.equal(toGroup(s).length, 0);
    assert.deepEqual([a.status, 'checkingFrom' in a, 'checkingNotices' in a], ['asked', false, false]);
  });

  test('two intakes of the same yes at once: one action', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    const a = s.answer('yes', { quote: q.sentKeys[0] });
    const [m1, m2] = await Promise.all([a.match(), a.match()]);
    assert.deepEqual(m1, m2);
    assert.equal(toGroup(s).length, 1);
    assert.equal(s.audits.length, 1);
  });

  test('two yeses at once, from both numbers: one action; the other is told it is being decided, or done', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    const [a, b] = [s.answer('yes', { quote: q.sentKeys[0] }), s.answer('Sí', { quote: q.sentKeys[1], from: WA.carlos2 })];
    await Promise.all([a.match(), b.match()]);
    assert.equal(toGroup(s).length, 1);
    const told = s.sent().filter((x) => x.text === `Already done: Q-${q.ref} was answered.` || x.text === `Being decided now: Q-${q.ref}.`);
    assert.equal(told.length, 1, JSON.stringify(s.sent().map((x) => x.text)));
  });

  test('a second yes gets "already done", where he wrote, and nothing else', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    const before = s.sent().length;
    const m = await s.answer(`${q.ref} yes`, { from: WA.carlos2 }).match();
    assert.equal(m.handled, true);
    assert.deepEqual(s.sent().slice(before).map((x) => [x.chat, x.text]), [[WA.carlos2, `Already done: Q-${q.ref} was answered.`]]);
    assert.equal(toGroup(s).length, 1);
  });

  test('a deny on deciding again is told, with its reason; nothing goes out', async () => {
    const docs = sendPolicyDocs();
    const dnc = { ...docs, persons: docs.persons.map((p) => (p._id === 'person:fake-client' ? { ...p, doNotContact: true } : p)) };
    const s = askEnv({ matchDocs: dnc });
    const ev = s.event('wa-message', { chat: WA.client, from: WA.client, body: 'Can Ottis confirm the fake order?', addressed: false });
    const out = await s.call('send_message', { chat_id: 'chat:fake-client', text: 'I will confirm it soon.' }, ev, { toolUseId: 'toolu_dnc' });
    const q = s.questions().find((x) => x._id === ok(out).question_id);
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    assert.deepEqual(s.sent().slice(2).map((x) => [x.chat, x.text]), [[WA.carlos, 'Not sent to Fake Client DM: do-not-contact.']]);
    assert.equal(s.sent().filter((x) => x.chat === WA.client).length, 0);
    assert.equal(s.actionOf(ev.id, 'toolu_dnc').status, 'refused');
    assert.deepEqual([s.audits[0].verdict, s.audits[0].error], ['deny', 'not-allowed']);
  });

  test('a yes at night: held until the morning, and he is told', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.advance(13 * 60 * MIN); // 23:00 local
    await s.answer('yes', { quote: q.sentKeys[0] }).match();
    assert.equal(toGroup(s).length, 0);
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'held');
    assert.deepEqual(s.sent().slice(2).map((x) => [x.chat, x.text]), [[WA.carlos, 'Held until 2026-12-10 08:00 Bogota: the message to Fake Group goes then if the rules allow it.']]);
  });
});

describe('the Stop switch off after the question (send.ottis-down)', () => {
  test('a yes is not used: the action keeps waiting, a talk line says so, nothing goes to WhatsApp; once Ottis runs, a yes acts', async () => {
    const s = askEnv();
    const { ev, q, toolUseId } = await asked(s);
    s.mem.docs('ottistools_state')[0].running = false;
    const first = s.answer('yes', { quote: q.sentKeys[0] });
    assert.equal((await first.match()).handled, true);
    await first.match(); // intake asking again: told once
    assert.equal(s.actionOf(ev.id, toolUseId).status, 'asked');
    assert.deepEqual(s.talk().map((l) => [l.kind, l.text, l.eventId]), [['notice', `Ottis is stopped; your yes to Q-${q.ref} was not used. Reply again once it runs.`, first.id]]);
    assert.equal(s.sent().length, 2, 'only the question, sent before');
    s.mem.docs('ottistools_state')[0].running = true;
    s.advance(MIN);
    await s.answer(`${q.ref} yes`).match();
    assert.deepEqual(toGroup(s).map((x) => x.text), ['I will check the fake invoice.'], 'the second yes acts: the first was not used up');
  });

  test("a session's answer still reaches its inbox; \"Passed to\" is not sent", async () => {
    const s = askEnv();
    const r = await s.session({ eventId: 'evt:20261209-fakesess03', sessionId: 'session:fake-builder', text: 'Should the fake build ship?' });
    s.mem.docs('ottistools_state')[0].running = false;
    await s.answer('Ship it.', { quote: s.questions().find((x) => x._id === r.questionId).sentKeys[0] }).match();
    assert.equal(s.inbox().length, 1);
    assert.equal(s.sent().length, 2);
  });
});

describe('anything else goes to the loop, linked to the question (6.2)', () => {
  test('a rule-3 "ok" could be meant for something else: not executed, the loop gets it with answers_question', async () => {
    const s = askEnv();
    const { q } = await asked(s, { text: 'I will check the fake invoice.' });
    s.advance(MIN);
    const m = await s.answer('ok').match();
    assert.equal(m.handled, false);
    assert.deepEqual(m.answersQuestion, {
      question_id: q._id,
      ref: q.ref,
      matched_by: 'next-message',
      asked_by: 'Ottis',
      question: 'May I send this message?',
      target_chat: { id: 'chat:fake-group', name: 'Fake Group' },
      proposed: { tool: 'send_message', to: 'Fake Group', text: 'I will check the fake invoice.', status: 'waiting' },
    });
    assertModelSafe(m.answersQuestion);
    assert.equal(toGroup(s).length, 0);
    assert.equal(s.sent().length, 2, 'nothing sent, nothing said');
  });

  test('"no" goes to the loop; under his event the question\'s target counts as named, once', async () => {
    const s = askEnv();
    const { q } = await asked(s);
    const a = s.answer('no, tell them next week', { quote: q.sentKeys[0] });
    const m = await a.match();
    assert.deepEqual([m.handled, m.answersQuestion.proposed.status], [false, 'waiting']);
    // The loop then works under the owner's event, linked as intake links it.
    const his = a.called({ questionId: m.questionId });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Next week, then.' }, his)).status, 'sent');
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'And one more thing.' }, his)).error, 'recipient-not-allowed');
  });

  test("an answer to Ottis's own ask_carlos question goes to the loop, a yes included", async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    const { question_id: id } = ok(await s.ask({ question: 'Should I confirm the fake meeting for Friday?', target_chat_id: 'chat:fake-group' }, ev));
    const q = s.questions()[0];
    const m = await s.answer('yes', { quote: q.sentKeys[0] }).match();
    assert.deepEqual([m.questionId, m.handled, m.answersQuestion.proposed, m.answersQuestion.target_chat.id], [id, false, null, 'chat:fake-group']);
  });
});

describe("the view's answers_question: a closed shape, ids and short text only", () => {
  const good = {
    question_id: 'q:0123456789abcdef0123',
    ref: 'KTRW',
    matched_by: 'quote',
    asked_by: 'Ottis',
    question: 'May I send this message?',
    target_chat: { id: 'chat:fake-group', name: 'Fake Group' },
    proposed: { tool: 'send_message', to: 'Fake Group', text: 'Later.', status: 'waiting' },
  };
  const view = (answers) => ({
    event_id: 'evt:20261209-fakeansw01',
    kind: 'wa-message',
    time_local: '2026-12-09 Wed 10:05 Bogota',
    chat: { id: 'chat:fake-owner-main', name: 'Fake Owner', type: 'dm' },
    sender: { name: 'Fake Owner', in_contacts: true, from_carlos: true },
    addressed: true,
    mentions_carlos: false,
    forwarded: false,
    message: { id: 'ABCDEF00000001', text: 'ok', quoted: null, media: null },
    answers_question: answers,
  });

  test('the shape B9 builds passes; null passes', () => {
    assert.equal(isAnswersQuestion(good), true);
    assert.equal(isView(view(good)), true);
    assert.equal(isView(view(null)), true);
  });

  test('anything else is refused: an extra field, a WhatsApp id, a number, a ref: target, a long text', () => {
    const bad = [
      { ...good, extra: 1 },
      { ...good, question: 'Write to 000000000000002@lid?' },
      { ...good, question: `Call +${'9'.repeat(11)}?` },
      { ...good, target_chat: { id: 'ref:abcdefabcdef', name: 'Somewhere' } },
      { ...good, target_chat: { id: '120363000000000001@g.us', name: 'Fake Group' } },
      { ...good, proposed: { ...good.proposed, text: 'x'.repeat(301) } },
      { ...good, proposed: { ...good.proposed, chatWaId: 'x' } },
      { ...good, question_id: 'q:fake' },
      { ...good, matched_by: 'guess' },
    ];
    for (const b of bad) {
      assert.equal(isAnswersQuestion(b), false, JSON.stringify(b));
      assert.equal(isView(view(b)), false, JSON.stringify(b));
    }
  });

  test('a question text holding a number is left out of the view, never shown', async () => {
    const s = askEnv();
    const ev = partnerEvent(s);
    ok(await s.ask({ question: 'Should I pay the 150000 invoice today?' }, ev));
    const m = await s.answer('yes', { quote: s.questions()[0].sentKeys[0] }).match();
    assert.equal(m.answersQuestion.question, null);
    assert.equal(isAnswersQuestion(m.answersQuestion), true);
  });
});

describe('linear-time ref and yes reading', () => {
  const N = 100_000;
  const timed = (fn) => {
    const t0 = performance.now();
    const out = fn();
    return [out, performance.now() - t0];
  };

  test('refAtStart: a long run of spaces answers fast and as before', () => {
    const text = ' '.repeat(N) + '!';
    const [out, ms] = timed(() => refAtStart(text));
    assert.equal(out, null);
    assert.ok(ms < 250, `took ${ms} ms`);
    assert.equal(refAtStart('  [ Q - ktrw ]: yes'), 'KTRW');
    assert.equal(refAtStart('[KTRW] yes'), 'KTRW');
  });

  test('isBareYes: a long run of end punctuation answers fast and as before', () => {
    const text = 'x' + ' '.repeat(N) + 'x';
    const [out, ms] = timed(() => isBareYes(text));
    assert.equal(out, false);
    assert.ok(ms < 250, `took ${ms} ms`);
    const [yes, ms2] = timed(() => isBareYes('¡"' + ' '.repeat(N) + 'Sí' + '!?. '.repeat(N / 4)));
    assert.equal(yes, true);
    assert.ok(ms2 < 250, `took ${ms2} ms`);
    assert.equal(isBareYes('  Yes!! '), true);
    assert.equal(isBareYes('   '), false);
  });
});
