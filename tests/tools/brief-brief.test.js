// brief: who may call it, what it holds (pending, reminders, commitments, what is new), where it goes, and that a
// commitment is only a candidate with a verbatim quote. Offline, scripted box.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMITMENTS_SYSTEM } from '../../tools/prompts/summary.ts';
import { answer, briefEnv, failure, HOUR, MIN, NOW, sentTexts, stubBox, userText, WA } from './brief-helpers.js';

const err = (out) => (out.result.is_error ? out.result.content : null);
const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
const isCommitments = (input) => input.system === COMMITMENTS_SYSTEM;
/** A box that condenses with a fixed text and answers the commitments call with `json`. */
const box = (json) => stubBox((input) => answer(isCommitments(input) ? (typeof json === 'function' ? json(input) : json) : 'A fake group summary.'));

describe('brief: who and when', () => {
  test('the morning event and Carlos’s events; not another person', async () => {
    const s = briefEnv();
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    ok(await s.run('brief', { date: '2026-12-09' }, s.carlosEvent('brief please')));
    const partner = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, send me the brief' });
    assert.equal(err(await s.run('brief', { date: '2026-12-09' }, partner)).error, 'not-allowed');
  });

  test('the date: real, today or next to it; under the morning event, that event’s own', async () => {
    const s = briefEnv();
    const ev = s.carlosEvent();
    assert.equal(err(await s.run('brief', { date: '2026-02-30' }, ev)).error, 'invalid-input');
    assert.equal(err(await s.run('brief', { date: '2026-11-01' }, ev)).error, 'invalid-input');
    ok(await s.run('brief', { date: '2026-12-10' }, ev));
    assert.equal(err(await s.run('brief', { date: '2026-12-08' }, s.scheduleEvent('2026-12-09'))).error, 'invalid-input');
  });
});

describe('brief: its parts', () => {
  test('pending items, reminders due that day, new messages, and the empty cases', async () => {
    const s = briefEnv();
    const empty = ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    assert.deepEqual(empty, { delivered_to: 'carlos', chats: 0, condensed: 0, full: 0 });
    const t = sentTexts(s).join('\n');
    for (const w of ['Brief for 2026-12-09', 'Open pending items: none.', 'Reminders due: none.', 'New in the last 24 hours: nothing.']) assert.ok(t.includes(w), w);

    const s2 = briefEnv();
    s2.mem.docs('ottistools_pending').push({ _id: 'pend:fake1', chatId: 'chat:fake-group', summary: 'Fake partner wants a quote for the fake invoice', reasons: ['please call me about the fake invoice'], status: 'open', at: new Date(NOW.getTime() - 5 * HOUR) });
    s2.mem.docs('ottistools_pending').push({ _id: 'pend:fake2', chatId: 'chat:fake-group', summary: 'A closed one', reasons: [], status: 'closed', at: NOW });
    s2.mem.docs('ottistools_reminders').push({ _id: 'rem:fake1', chatId: 'chat:fake-tester', topic: 'invoice', note: 'Follow up on the fake invoice', status: 'scheduled', dueAt: new Date('2026-12-09T18:00:00.000Z') });
    s2.mem.docs('ottistools_reminders').push({ _id: 'rem:fake2', chatId: 'chat:fake-tester', topic: 'later', note: 'Next week only', status: 'scheduled', dueAt: new Date('2026-12-20T18:00:00.000Z') });
    s2.seed(WA.group, 2);
    const out = ok(await s2.run('brief', { date: '2026-12-09' }, s2.scheduleEvent()));
    assert.equal(out.chats, 1);
    const text = sentTexts(s2).join('\n');
    assert.ok(text.includes('Fake partner wants a quote for the fake invoice (Fake Group)'));
    assert.ok(text.includes('please call me about the fake invoice'));
    assert.ok(!text.includes('A closed one'));
    assert.ok(text.includes('Follow up on the fake invoice'));
    assert.ok(!text.includes('Next week only'));
    assert.ok(text.includes('fake news number 1'));
  });
});

describe('brief: delivery', () => {
  test('the morning brief goes to both of Carlos’s numbers, signed, English header', async () => {
    const s = briefEnv();
    s.seed(WA.group, 2);
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    assert.deepEqual(new Set(s.sent().map((x) => x.chat)), new Set([WA.carlos, WA.carlos2]));
    assert.ok(sentTexts(s).every((t) => t.startsWith('Brief for 2026-12-09')));
  });

  test('when Carlos is active in the panel, the morning brief goes to the talk thread, not WhatsApp', async () => {
    const s = briefEnv();
    s.mem.docs('ottismanager_presence').push({ _id: s.carlosUser.toHexString(), at: new Date(NOW.getTime() - MIN) });
    s.seed(WA.group, 2);
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    assert.equal(s.wa.sends.length, 0);
    assert.equal(s.talk().length, 1);
    assert.equal(s.talk()[0].kind, 'notice');
    assert.ok(s.talk()[0].text.startsWith('Brief for 2026-12-09'));
  });

  test('asked from the talk page: the talk thread', async () => {
    const s = briefEnv();
    ok(await s.run('brief', { date: '2026-12-09' }, s.event('carlos-session', { body: 'my brief, please' })));
    assert.equal(s.wa.sends.length, 0);
    assert.equal(s.talk().length, 1);
  });

  test('the stop switch: nothing delivered, the model is told', async () => {
    const s = briefEnv({ running: false });
    const out = await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent());
    assert.equal(err(out).error, 'unavailable');
    assert.equal(s.wa.sends.length, 0);
  });

  test('the receipt holds counts only: no names, no text', async () => {
    const s = briefEnv({ box: box('[]') });
    s.seed(WA.group, 10);
    const out = await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent());
    assert.deepEqual(Object.keys(ok(out)).sort(), ['chats', 'condensed', 'delivered_to', 'full']);
  });
});

describe('brief: commitments', () => {
  const lines = ['I will send the fake contract tomorrow morning', 'Fine, thanks', 'Carlos will call the fake supplier on Friday'];
  const seedGroup = (s) => lines.forEach((l, i) => s.seed(WA.group, 1, { body: () => l, agoMin: 90 - i }));

  test('only candidates whose quote is verbatim in a source message are listed, as candidates', async () => {
    const b = box(
      JSON.stringify([
        { who: 'Fake Partner', what: 'Send the fake contract', due: 'tomorrow morning', quote: 'I will send the fake contract tomorrow morning' },
        { who: 'Fake Partner', what: 'Pay the fake bill', due: null, quote: 'I will pay the fake bill by Monday' },
        { who: 'Carlos', what: 'Call the fake supplier', due: 'Friday', quote: 'call the  fake supplier\non Friday' },
        { who: 'Someone', what: 'Too short', due: null, quote: 'Fine' },
      ]),
    );
    const s = briefEnv({ box: b });
    seedGroup(s);
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    const text = sentTexts(s).join('\n');
    assert.ok(text.includes('Possible commitments (candidates only; nothing was sent to anyone and no reminder was set)'));
    assert.ok(text.includes('- Fake Partner said: "I will send the fake contract tomorrow morning" (Fake Group) — box: Send the fake contract (due: tomorrow morning)'));
    assert.ok(text.includes('Fake Partner said: "Carlos will call the fake supplier on Friday"'), 'whitespace folding only; the shown words are the message’s own');
    assert.ok(!text.includes('Pay the fake bill'), 'a quote that is not in any message is dropped');
    assert.ok(!text.includes('Too short'));
    // Nothing sent to anyone else, no reminder made.
    assert.ok(s.sent().every((x) => x.chat === WA.carlos || x.chat === WA.carlos2));
    assert.equal(s.mem.docs('ottistools_reminders').length, 0);
  });

  test('the prompt is fixed text; chat text only in the user turn; nothing but the commitments call has tools', async () => {
    const b = box('[]');
    const s = briefEnv({ box: b });
    seedGroup(s);
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    const call = b.calls.find((c) => isCommitments(c));
    assert.ok(call);
    assert.ok(userText(call).includes('I will send the fake contract'));
    assert.ok(!call.system.includes('fake contract'));
    assert.equal(call.kind, 'summary');
    assert.equal(call.tools, undefined);
    assert.ok(sentTexts(s).join('\n').includes('Possible commitments: none found.'));
  });

  test('Ottis’s own messages are not read for commitments; garbage from the box means no candidates', async () => {
    const b = box('Sure! Here are the commitments: not json at all');
    const s = briefEnv({ box: b });
    s.wa.receive(WA.group, { fromMe: true, body: 'I promise a fake reply tomorrow', timestamp: Math.floor((NOW.getTime() - 30 * MIN) / 1000) });
    s.seed(WA.group, 1, { body: () => 'a fake line from the partner' });
    ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    assert.ok(!userText(b.calls[0]).includes('I promise a fake reply'));
    const t = sentTexts(s).join('\n');
    assert.ok(!t.includes(' said: "'));
    assert.ok(t.includes('Possible commitments: not checked'), 'a non-JSON answer is not checked, not "none found"');
    assert.ok(!t.includes('none found'));
  });

  test('the box down: the brief still goes, with full text and a line saying commitments were not checked', async () => {
    const b = stubBox(() => failure('box-paused'));
    const s = briefEnv({ box: b });
    seedGroup(s);
    s.seed(WA.passallGroup, 10, { agoMin: 50 });
    const out = ok(await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent()));
    assert.deepEqual(out, { delivered_to: 'carlos', chats: 2, condensed: 0, full: 2 });
    assert.equal(b.calls.length, 1, 'paused once: no more asking');
    const text = sentTexts(s).join('\n');
    assert.ok(text.includes('Possible commitments: not checked'));
    assert.ok(text.includes('fake news number 9'));
  });

  test('no commitments in a catch_up', async () => {
    const b = box('[{"who":"x","what":"y","due":null,"quote":"I will send the fake contract tomorrow morning"}]');
    const s = briefEnv({ box: b });
    seedGroup(s);
    ok(await s.run('catch_up', { since: '2026-12-09T10:00:00.000Z' }, s.carlosEvent()));
    assert.ok(!b.calls.some(isCommitments));
  });
});
