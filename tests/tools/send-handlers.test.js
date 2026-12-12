// send_message and relay on an in-memory Mongo and the OpenWA fake: one case per row of the recipient guard, the
// verdicts and the obligations, plus no-leak, duplicates and rates, an unknown outcome and its single check, and
// fail-closed paths. Asserts what went out, what the model got, what the action keeps. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { carlosActiveInSession, markInboxRead } from '../../tools/handlers/facts.ts';
import { createSendSweep } from '../../tools/handlers/outcome.ts';
import { TOOLS_TALK_AUTHOR } from '../../tools/events/model.ts';
import { sendEnv, sendPolicyDocs, WA, NOW } from './send-helpers.js';

const MIN = 60 * 1000;
const err = (out) => (out.result.is_error ? out.result.content : null);
const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
const carlosEvent = (s, body, more = {}) => s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body, ...more });
const partnerEvent = (s, more = {}) => s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?', ...more });

describe('5.3 the recipient guard', () => {
  test('Carlos: his event\'s own chat is allowed (send.carlos-whatsapp; no confirmation in his own chat)', async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, what is pending?');
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Two fake items are pending.' }, ev);
    const c = ok(out);
    assert.equal(c.status, 'sent');
    assert.equal(s.sent().length, 1, 'no confirmation to his own chat');
    assert.deepEqual([s.sent()[0].chat, s.sent()[0].text], [WA.carlos, 'Two fake items are pending.']);
    assert.deepEqual(c.message_ids, [s.sent()[0].key]);
    const a = out.action();
    assert.deepEqual([a.status, a.chatId, a.sentKeys, a.channel], ['sent', 'chat:fake-owner-main', c.message_ids, 'whatsapp']);
    assert.ok(a.sentAt instanceof Date && /^[0-9a-f]{64}$/.test(a.textHash) && a.text === 'Two fake items are pending.');
    assert.deepEqual([out.audit.verdict, out.audit.ruleId, out.audit.actor.trust, out.audit.targetChatId], ['allow', 'rule:send.carlos-whatsapp', 'carlos-whatsapp', 'chat:fake-owner-main']);
  });

  test('Carlos: a chat he named (accents and case ignored) is allowed, and he gets the confirmation', async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, dile a FAKE GROUP que la reunión es el viernes');
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'La reunión es el viernes.' }, ev);
    assert.equal(ok(out).status, 'sent');
    const [send, confirm] = s.sent();
    assert.deepEqual([send.chat, send.text], [WA.group, 'La reunión es el viernes.']);
    assert.deepEqual([confirm.chat, confirm.text], [WA.carlos, 'Sent to Fake Group: La reunión es el viernes.']);
    const [n] = out.action().notices;
    assert.deepEqual([n.kind, n.status, n.ruleId, n.sends.map((x) => [x.chatId, x.status, x.key])], ['confirm', 'sent', undefined, [['chat:fake-owner-main', 'sent', confirm.key]]]);
    assert.deepEqual(out.audit.obligations, ['confirm-to-carlos']);
  });

  test("Carlos: a chat he did not name is refused, pointing to ask_carlos; nothing is recorded as sent", async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, hello');
    const out = await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Hi.' }, ev);
    assert.deepEqual(err(out), { error: 'recipient-not-allowed', message: 'That recipient is not allowed under this event; ask Carlos first.', use: 'ask_carlos' });
    assert.equal(s.wa.sends.length, 0);
    assert.equal(out.action().status, 'refused');
  });

  test('Carlos: the target of the question he answers, once', async () => {
    const s = sendEnv();
    s.mem.docs('ottistools_questions').push({ _id: 'q:fake-1', ref: 'KTRW', status: 'open', at: NOW, targetChatId: 'chat:fake-tester' });
    const ev = carlosEvent(s, 'yes', { links: { questionId: 'q:fake-1' } });
    // What intake's match left: an answer naming the question by its ref, so its target counts.
    s.mem.docs('ottistools_actions').push({ _id: `code:answer:${ev.id}`, eventId: ev.id, toolUseId: 'code:answer', questionId: 'q:fake-1', by: 'ref' });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Carlos says yes.' }, ev)).status, 'sent');
    assert.equal(s.mem.docs('ottistools_questions')[0].targetUsedBy.eventId, ev.id);
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'And one more thing.' }, ev)).error, 'recipient-not-allowed');
    assert.equal(s.sent().filter((x) => x.chat === WA.tester).length, 1);
  });

  test('Carlos: a ref: from list_chats under this event is allowed; a new recipient is asked in session (5.4, Carlos actor)', async () => {
    const asks = [];
    const s = sendEnv({
      onAsk: async (req) => {
        asks.push(req);
        return { status: 'awaiting_approval', approvalId: 'fake-approval-1' };
      },
    });
    const ref = 'ref:abcdefabcdef';
    const ev = carlosEvent(s, 'Ottis, post the fake menu in that other group', { seenChats: [{ ref, waId: WA.offList }] });
    const out = await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, ev);
    assert.deepEqual(ok(out), { status: 'awaiting_approval' });
    assert.equal(s.wa.sends.length, 0);
    const [req] = asks;
    assert.deepEqual([req.actorIsCarlos, req.ruleId, req.reason], [true, 'rule:send.carlos-wa-new-recipient', 'confirm-in-session']);
    assert.deepEqual(req.proposed, { tool: 'send_message', input: { chat_id: ref, text: 'The fake menu is ready.' }, to: { kind: 'chat', id: ref, name: 'Unknown chat' }, text: 'The fake menu is ready.', urgent: false });
    assert.equal(req.trigger.text, 'Ottis, post the fake menu in that other group');
    assert.ok(!JSON.stringify(req.proposed).includes('@'), 'no WhatsApp id in what Carlos is shown');
    const a = out.action();
    assert.deepEqual([a.status, a.approvalId, a.proposed.to.id], ['awaiting-approval', 'fake-approval-1', ref]);
    // An unknown ref (not given out under this event) is an invented id.
    assert.equal(err(await s.call('send_message', { chat_id: 'ref:zzzzzzzzzzzz', text: 'x' }, ev)).error, 'unknown-chat');
  });

  test('Carlos in session: panel posts to the talk thread with no engine request; panel is refused under other events', async () => {
    const s = sendEnv();
    const talk = s.event('carlos-session', { body: 'Ottis, what is on my list?' });
    const out = await s.call('send_message', { chat_id: 'panel', text: 'Two fake items.' }, talk);
    assert.deepEqual(ok(out), { status: 'sent_to_panel' });
    const [line] = s.talk();
    assert.deepEqual([line.userId, line.kind, line.text, line.eventId], [TOOLS_TALK_AUTHOR, 'reply', 'Two fake items.', talk.id]);
    assert.equal(out.audit.verdict, undefined, 'no engine request');
    assert.deepEqual([out.action().status, out.action().chatId], ['posted', 'panel']);
    assert.equal(s.wa.sends.length, 0);
    const other = partnerEvent(s);
    assert.equal(err(await s.call('send_message', { chat_id: 'panel', text: 'Hi.' }, other)).error, 'recipient-not-allowed');
  });

  test("anyone else: the event's chat, answered as Ottis's own session (send.ottis-answers, addressed)", async () => {
    const s = sendEnv();
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice.', reply_to_id: ev.key }, ev);
    assert.equal(ok(out).status, 'sent');
    assert.deepEqual([s.sent()[0].chat, s.sent()[0].quotedKey], [WA.group, ev.key]);
    assert.deepEqual([out.audit.ruleId, out.audit.actor.id, out.audit.actor.trust], ['rule:send.ottis-answers', 'session:ottis', 'internal-session']);
  });

  test("anyone else: another chat is refused; Carlos's chats point to ask_carlos or add_pending", async () => {
    const s = sendEnv();
    const ev = partnerEvent(s);
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Hi.' }, ev)).error, 'recipient-not-allowed');
    const toCarlos = err(await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Carlos, the partner asks.' }, ev));
    assert.deepEqual([toCarlos.error, toCarlos.use], ['recipient-not-allowed', 'ask_carlos']);
    assert.match(toCarlos.message, /use ask_carlos, or add_pending/);
    assert.equal(s.wa.sends.length, 0);
  });

  test("anyone else: relay to a session over an active route in from the event's chat; none without a route", async () => {
    const s = sendEnv();
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const ev = partnerEvent(s, { body: 'The fake build is green.' });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev);
    assert.deepEqual(ok(out), { status: 'sent' });
    const [item] = s.inbox();
    assert.deepEqual(
      [item.sessionId, item.kind, item.text, item.from, item.chat, item.sender, item.readAt],
      ['session:fake-builder', 'relay', 'The fake build is green.', { kind: 'route', routeId: 'route:fake-group--fake-builder' }, { id: 'chat:fake-group', name: 'Fake Group' }, { name: 'Fake Partner' }, null],
    );
    assert.equal(item.expiresAt - item.at, 14 * 24 * 60 * MIN);
    assert.ok(!JSON.stringify(item).includes('@'), 'never a WhatsApp id');
    assert.deepEqual([out.action().status, out.audit.ruleId], ['delivered', 'rule:relay.route-in']);
    // From a chat with no route: refused before anything is read.
    const tester = s.event('wa-message', { chat: WA.tester, from: WA.tester, body: 'Ottis, tell the builder' });
    assert.equal(err(await s.call('relay', { from_chat: 'chat:fake-tester', message_id: tester.key, to: 'session:fake-builder' }, tester)).error, 'recipient-not-allowed');
  });

  test("reminder: its own chat (as Ottis, addressed as it was set); nothing else", async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Reminder: the fake invoice is due.' }, ev);
    assert.equal(ok(out).status, 'sent');
    assert.equal(out.audit.ruleId, 'rule:send.ottis-answers');
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Reminder.' }, ev)).error, 'recipient-not-allowed');
  });

  test('schedule: no recipient at all', async () => {
    const s = sendEnv();
    const ev = s.event('schedule', {});
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Brief.' }, ev)).error, 'recipient-not-allowed');
  });

  test('relay sanity: never to the same chat; only a seen message; never an excluded author', async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, forward that to Fake Tester');
    assert.match(err(await s.call('relay', { from_chat: 'chat:fake-owner-main', message_id: ev.key, to: 'chat:fake-owner-main' }, ev)).message, /never relayed to the chat it is in/);
    assert.equal(err(await s.call('relay', { from_chat: 'chat:fake-group', message_id: 'ABCDEF012345', to: 'chat:fake-tester' }, ev)).error, 'unknown-message');
    const hidden = s.message(WA.group, { from: WA.excluded, body: 'a fake excluded line' });
    const ev2 = carlosEvent(s, 'Ottis, forward that to Fake Tester', { seenMore: [{ id: hidden.key, chatId: 'chat:fake-group' }] });
    assert.deepEqual(err(await s.call('relay', { from_chat: 'chat:fake-group', message_id: hidden.key, to: 'chat:fake-tester' }, ev2)), { error: 'not-allowed', message: 'Not allowed: excluded-person.' });
    assert.equal(s.wa.sends.length, 0);
  });

  test('relay to a chat forwards the stored original (never model text), decided with its kind, then confirms', async () => {
    const s = sendEnv();
    const m = s.message(WA.group, { body: 'The fake invoice is 40 soles.' });
    const ev = carlosEvent(s, 'Ottis, forward that to Fake Tester', { seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'chat:fake-tester' }, ev);
    assert.equal(ok(out).status, 'sent');
    const [fwd, confirm] = s.sent();
    assert.deepEqual([fwd.op, fwd.chat, fwd.forwardedKey], ['forward', WA.tester, m.key]);
    assert.equal(confirm.text, 'Sent to Fake Tester DM: The fake invoice is 40 soles.');
    assert.deepEqual([out.action().text, out.action().source], ['The fake invoice is 40 soles.', { chatId: 'chat:fake-group', key: m.key }]);
  });

  test('relay from a ref: chat (outside the directory): a message seen under its ref forwards from its WhatsApp chat', async () => {
    const s = sendEnv();
    const ref = 'ref:abcdefabcdef';
    const m = s.message(WA.offList, { body: 'The fake menu for Friday.' });
    const ev = carlosEvent(s, 'Ottis, forward that to Fake Tester', { seenChats: [{ ref, waId: WA.offList }], seenMore: [{ id: m.key, chatId: ref }] });
    const out = await s.call('relay', { from_chat: ref, message_id: m.key, to: 'chat:fake-tester' }, ev);
    assert.equal(ok(out).status, 'sent');
    const [fwd] = s.sent();
    assert.deepEqual([fwd.op, fwd.chat, fwd.forwardedKey], ['forward', WA.tester, m.key]);
    assert.deepEqual(out.action().source, { chatId: ref, key: m.key });
    // The same id under the directory chat id it is not in is not seen.
    assert.equal(err(await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'chat:fake-tester' }, ev)).error, 'unknown-message');
  });
});

describe('5.4 verdicts', () => {
  test('deny with hold (quiet hours): held until the next 08:00 Bogota, nothing sent', async () => {
    const s = sendEnv();
    s.clock.now = new Date('2026-12-10T04:30:00Z'); // 23:30 local
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check tomorrow.' }, ev);
    assert.deepEqual(ok(out), { status: 'held', until: '2026-12-10T13:00:00.000Z' });
    const a = out.action();
    assert.deepEqual([a.status, a.heldUntil.toISOString(), a.proposed.text, a.proposed.to.id], ['held', '2026-12-10T13:00:00.000Z', 'I will check tomorrow.', 'chat:fake-group']);
    assert.equal(s.wa.sends.length, 0);
  });

  test("deny with hold (the Stop switch is off): held with no time; urgent counts only under Carlos's events", async () => {
    const s = sendEnv({ running: false });
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'On it.', urgent: true }, ev);
    assert.deepEqual(ok(out), { status: 'held', until: null });
    assert.deepEqual([out.action().heldUntil, out.audit.ruleId], [null, 'rule:send.ottis-down']);
    assert.equal(out.action().proposed.urgent, false, 'urgent is ignored under a non-Carlos event');
  });

  test('deny with tell-in-session: Carlos is active in session, so the talk thread gets it, not WhatsApp', async () => {
    const s = sendEnv();
    s.mem.docs('ottismanager_presence').push({ _id: s.carlosUser.toHexString(), at: new Date(NOW.getTime() - MIN) });
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: call the fake dentist.' }, ev);
    assert.deepEqual(ok(out), { status: 'sent_to_panel' });
    assert.deepEqual([s.talk()[0].kind, s.talk()[0].text, s.talk()[0].userId], ['tell-in-session', 'Reminder: call the fake dentist.', TOOLS_TALK_AUTHOR]);
    assert.equal(s.wa.sends.length, 0);
    assert.equal(out.audit.ruleId, 'rule:send.carlos-active');
  });

  test('carlosActiveInSession: a ping under 10 minutes old, newer than his last WhatsApp event', async () => {
    const s = sendEnv();
    const presence = s.mem.docs('ottismanager_presence');
    assert.equal(await carlosActiveInSession(s.db, NOW), false, 'no ping');
    presence.push({ _id: s.carlosUser.toHexString(), at: new Date(NOW.getTime() - 11 * MIN) });
    assert.equal(await carlosActiveInSession(s.db, NOW), false, 'too old');
    presence.push({ _id: s.carlosUser, at: new Date(NOW.getTime() - 2 * MIN) });
    assert.equal(await carlosActiveInSession(s.db, NOW), true);
    s.mem.docs('events').push({ _id: 'evt:20261209-fakewa0001', at: new Date(NOW.getTime() - MIN), actor: { trust: 'carlos-whatsapp' } });
    assert.equal(await carlosActiveInSession(s.db, NOW), false, 'he wrote from WhatsApp since');
    presence.push({ _id: 'someone-else', at: NOW });
    assert.equal(await carlosActiveInSession(s.db, NOW), false, "only the Carlos user's pings count");
  });

  test("deny, anything else: not-allowed with the rule's reason (do-not-contact, no-secrets)", async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, write to Fake Distant');
    assert.deepEqual(err(await s.call('send_message', { chat_id: 'chat:fake-dnc', text: 'Hello.' }, ev)), { error: 'not-allowed', message: 'Not allowed: do-not-contact.' });
    const partner = partnerEvent(s);
    const code = String(Date.now() % 900000 + 100000);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: `The code is ${code}` }, partner);
    assert.deepEqual(err(out), { error: 'not-allowed', message: 'Not allowed: no-secrets.' });
    assert.deepEqual([out.audit.ruleId, out.action().status], ['rule:send.secrets', 'refused']);
    assert.equal(s.wa.sends.length, 0);
  });

  test('ask under any other actor: a code-built question (B9 hook); until B9, unavailable and nothing done', async () => {
    const asks = [];
    const s = sendEnv({
      onAsk: async (req) => {
        asks.push(req);
        return { status: 'asked_carlos', questionId: 'q:fake-2' };
      },
    });
    const ev = partnerEvent(s, { addressed: false });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Shall I check it?' }, ev);
    assert.deepEqual(ok(out), { status: 'asked_carlos', question_id: 'q:fake-2' });
    assert.deepEqual([asks[0].actorIsCarlos, asks[0].ruleId, asks[0].actor.id], [false, 'rule:send.needs-ok', 'session:ottis']);
    assert.deepEqual([out.action().status, out.action().questionId], ['asked', 'q:fake-2']);
    const plain = sendEnv();
    const ev2 = partnerEvent(plain, { addressed: false });
    const out2 = await plain.call('send_message', { chat_id: 'chat:fake-group', text: 'Shall I check it?' }, ev2);
    assert.deepEqual([err(out2).error, out2.action().status, plain.wa.sends.length], ['unavailable', 'refused', 0]);
    assert.match(err(out2).message, /needs Carlos's OK/);
  });
});

describe('5.5 obligations', () => {
  test('verbatim with the chat signature, both Carlos numbers, English: a reminder in his chat (send.reach-carlos)', async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: call the fake dentist today.' }, ev);
    const c = ok(out);
    const sent = s.sent();
    assert.deepEqual(sent.map((x) => x.chat), [WA.carlos, WA.carlos2], 'one per number');
    for (const x of sent) assert.equal(x.text, 'Reminder: call the fake dentist today.\n\n— Ottis');
    assert.deepEqual(c.message_ids, sent.map((x) => x.key));
    assert.deepEqual(out.action().sends.map((x) => [x.chatId, x.status]), [['chat:fake-owner-main', 'sent'], ['chat:fake-owner-second', 'sent']]);
    assert.deepEqual(out.audit.obligations, ['verbatim', 'both-carlos-numbers', 'english']);
  });

  test('both-carlos-numbers: one failure does not stop the other, and each id is logged', async () => {
    const s = sendEnv();
    s.wa.failNext({ mode: 'before' });
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: the fake bill.' }, ev);
    assert.equal(ok(out).message_ids.length, 1);
    assert.deepEqual(out.action().sends.map((x) => [x.chatId, x.status, x.code ?? null]), [['chat:fake-owner-main', 'failed', 'unavailable'], ['chat:fake-owner-second', 'sent', null]]);
    assert.equal(out.action().status, 'sent');
  });

  test('english: a text that is not English is refused (not-english) and nothing is sent', async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Recordatorio: llama al dentista de mentira.' }, ev);
    assert.equal(err(out).error, 'not-english');
    assert.equal(s.wa.sends.length, 0);
  });

  test("sign-relay: Carlos's relay to a session he named; `from` is set by the server", async () => {
    const s = sendEnv();
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const ev = carlosEvent(s, 'Ottis, send this to fake-builder: the fake API is down');
    const out = await s.call('relay', { from_chat: 'chat:fake-owner-main', message_id: ev.key, to: 'session:fake-builder' }, ev);
    assert.deepEqual(ok(out), { status: 'sent' });
    const [item] = s.inbox();
    assert.deepEqual([item.from, item.text, item.sender], [{ kind: 'carlos-whatsapp' }, 'Ottis, send this to fake-builder: the fake API is down', { name: 'Carlos' }]);
    assert.deepEqual(out.audit.obligations, ['verbatim', 'sign-relay']);
  });

  test('hold + notify-carlos: a relay to an offline session is held, and Carlos gets a fixed notice decided as Ottis', async () => {
    const s = sendEnv();
    const ev = partnerEvent(s, { body: 'The fake build is red.' });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev);
    assert.deepEqual(ok(out), { status: 'held', until: null });
    assert.equal(s.inbox().length, 0);
    const notices = s.sent();
    assert.deepEqual(notices.map((x) => x.chat), [WA.carlos, WA.carlos2], 'reach-carlos: both numbers');
    assert.equal(notices[0].text, 'A message for fake-builder is held: the session is offline. It goes when the session reads its inbox.\n\n— Ottis');
    assert.ok(!notices[0].text.includes('red'), 'no content in the notice');
    const [n] = out.action().notices;
    assert.deepEqual([n.kind, n.status, n.ruleId, n.sends.length], ['notify', 'sent', 'rule:send.reach-carlos', 2]);
  });

  test('media relayed to a session is saved to the media store first, and its item names it (B10)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ottis-media-'));
    try {
      const s = sendEnv({ mediaDir: dir });
      await markInboxRead(s.db, 'session:fake-builder', NOW);
      const m = s.message(WA.group, { body: '', media: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' } });
      const ev = carlosEvent(s, 'Ottis, send that photo to fake-builder', { seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
      const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'session:fake-builder' }, ev);
      assert.equal(ok(out).status, 'sent');
      const [item] = s.inbox();
      const [saved] = s.mem.docs('ottistools_media');
      assert.deepEqual(item.media, { id: saved._id, mime: 'image/png', size: 3, name: null });
      assert.deepEqual([saved.chatId, saved.messageKey, saved.kind, saved.size], ['chat:fake-group', m.key, 'download', 3]);
      assert.deepEqual([...(await readFile(join(dir, saved.file)))], [1, 2, 3]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('media that cannot be saved is not relayed to a session (B10)', async () => {
    const s = sendEnv({ mediaDir: join(tmpdir(), 'ottis-media-missing-dir-b10') });
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const m = s.message(WA.group, { body: '', media: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' } });
    const ev = carlosEvent(s, 'Ottis, send that photo to fake-builder', { seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'session:fake-builder' }, ev);
    assert.equal(err(out).error, 'unavailable');
    assert.equal(s.inbox().length, 0);
  });

  test('an obligation the tool cannot meet refuses the action (fail closed)', async () => {
    const docs = sendPolicyDocs();
    docs.rules = docs.rules.map((r) => (r._id === 'rule:send.ottis-answers' ? { ...r, obligations: [{ kind: 'record-grant' }] } : r));
    const s = sendEnv({ docs });
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'On it.' }, ev);
    assert.equal(err(out).error, 'unavailable');
    assert.equal(s.wa.sends.length, 0);
  });
});

describe('content: no-leak, duplicates, rates', () => {
  test('no-leak: a client chat never gets another person, a phone or an email', async () => {
    const s = sendEnv();
    const ev = carlosEvent(s, 'Ottis, tell Fake Client DM the fake invoice is ready');
    const leak = await s.call('send_message', { chat_id: 'chat:fake-client', text: 'Fake Partner will bring the fake invoice.' }, ev);
    assert.deepEqual([err(leak).error, err(leak).use], ['no-leak', 'ask_carlos']);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-client', text: 'Fake Client, the fake invoice is ready.' }, ev)).status, 'sent');
  });

  test('duplicates: the same text to the same chat within 30 minutes is refused; after, it may go', async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'The fake invoice is due.' }, ev)).status, 'sent');
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-group', text: ' The fake invoice is due. ' }, ev)).error, 'duplicate');
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Another fake line.' }, ev)).status, 'sent');
    s.clock.now = new Date(NOW.getTime() + 31 * MIN);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'The fake invoice is due.' }, ev)).status, 'sent');
    assert.equal(s.sent().length, 3);
  });

  test('duplicates at once: of two identical calls running together, exactly one goes out', async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    const outs = await Promise.all([1, 2].map(() => s.call('send_message', { chat_id: 'chat:fake-group', text: 'Only once, please.' }, ev)));
    assert.deepEqual(outs.map((o) => (o.result.is_error ? o.result.content.error : o.result.content.status)).sort(), ['duplicate', 'sent']);
    assert.equal(s.sent().length, 1);
  });

  test('rates: 6 per chat per 10 minutes, 40 an hour overall', async () => {
    const s = sendEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    for (let i = 1; i <= 6; i++) assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: `Fake line ${i}.` }, ev)).status, 'sent');
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Fake line 7.' }, ev)).error, 'rate-limited');
    s.clock.now = new Date(NOW.getTime() + 11 * MIN);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Fake line 8.' }, ev)).status, 'sent');

    const g = sendEnv();
    for (let i = 0; i < 40; i++) g.mem.docs('ottistools_actions').push({ _id: new ObjectId(), eventId: 'evt:20261209-fakeother1', toolUseId: `toolu_other${i}`, status: 'sent', channel: 'whatsapp', chatId: `chat:fake-other-${i}`, at: NOW, limitAt: NOW });
    const ev2 = g.event('reminder', { chat: 'chat:fake-group', addressed: true });
    assert.equal(err(await g.call('send_message', { chat_id: 'chat:fake-group', text: 'One too many.' }, ev2)).error, 'rate-limited');
    assert.equal(g.wa.sends.length, 0);
  });
});

describe('5.7 an unknown outcome: told so, checked once, never sent again', () => {
  const sweepOf = (s, alerts = s.alerts) =>
    createSendSweep({
      db: () => s.db,
      openwa: s.openwa,
      raise: async (type, ids) => {
        alerts.push({ type, ids });
        return true;
      },
      directory: () => s.dir,
      now: () => s.clock.now,
    });

  test('delivered after all: the one check finds it and marks the action sent', async () => {
    const s = sendEnv();
    s.wa.failNext({ mode: 'after' });
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Maybe sent.' }, ev);
    assert.deepEqual(ok(out), { status: 'unknown', message: 'It may have gone through; do not send it again.' });
    const a = out.action();
    assert.deepEqual([a.status, a.sends[0].status, a.checkAt.getTime() - NOW.getTime()], ['unknown', 'unknown', 30_000]);
    const sweep = sweepOf(s);
    s.clock.now = new Date(NOW.getTime() + 10_000);
    assert.equal(await sweep.runOnce(), 0, 'not due yet');
    s.clock.now = new Date(NOW.getTime() + 31_000);
    assert.equal(await sweep.runOnce(), 1);
    const after = out.action();
    assert.deepEqual([after.status, after.sentKeys, after.checkAt, after.sends[0].checked], ['sent', [s.wa.sends[0].key], null, true]);
    assert.equal(await sweep.runOnce(), 0, 'checked once');
    assert.equal(s.wa.sends.length, 1, 'never sent again');
    assert.equal(s.alerts.length, 0);
  });

  test('not found: the action is failed, tools.send-unknown is raised, nothing is sent again', async () => {
    let attempts = 0;
    const s = sendEnv({
      wrapOpenwa: (o) => ({
        ...o,
        sendText: async () => {
          attempts += 1;
          return { status: 'unknown' };
        },
      }),
    });
    const ev = partnerEvent(s);
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Lost in transit.' }, ev);
    assert.equal(ok(out).status, 'unknown');
    s.clock.now = new Date(NOW.getTime() + 31_000);
    assert.equal(await sweepOf(s).runOnce(), 1);
    const a = out.action();
    assert.deepEqual([a.status, a.sends[0].status, a.sends[0].code], ['failed', 'failed', 'not-found']);
    assert.deepEqual(s.alerts, [{ type: 'tools.send-unknown', ids: { kind: 'send_message', count: 1 } }]);
    assert.equal(attempts, 1);
  });

  test('a failed send maps to 5.7 codes and says nothing was sent', async () => {
    const s = sendEnv({ wrapOpenwa: (o) => ({ ...o, sendText: async () => ({ status: 'failed', code: 'rejected' }) }) });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Rejected.' }, partnerEvent(s));
    assert.deepEqual(err(out), { error: 'unavailable', message: 'WhatsApp could not take the message now; nothing was sent.' });
    assert.deepEqual([out.action().status, out.action().code], ['failed', 'rejected']);
    const r = sendEnv({ wrapOpenwa: (o) => ({ ...o, sendText: async () => ({ status: 'failed', code: 'rate-limited' }) }) });
    assert.equal(err(await r.call('send_message', { chat_id: 'chat:fake-group', text: 'Limited.' }, partnerEvent(r))).error, 'rate-limited');
  });

  test('a database failure before any send answers "nothing was done"', async () => {
    const s = sendEnv();
    s.mem.fail.add('betterauth_user');
    const log = console.error;
    console.error = () => undefined;
    let out;
    try {
      out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Hello.' }, partnerEvent(s));
    } finally {
      console.error = log;
    }
    assert.deepEqual(err(out), { error: 'unavailable', message: 'The service cannot do this now; nothing was done.' });
    assert.equal(s.wa.sends.length, 0);
  });
});

// --- Cases for review findings ---------------------------------------------------------------

/** The fixture with some rules' obligations or routes changed. */
function docsWith({ rules = {}, routes = {} } = {}) {
  const docs = sendPolicyDocs();
  docs.rules = docs.rules.map((r) => (rules[r._id] ? { ...r, ...rules[r._id] } : r));
  docs.routes = docs.routes.map((r) => (routes[r._id] ? { ...r, ...routes[r._id] } : r));
  return docs;
}
const ROUTE = 'route:fake-group--fake-builder';
/** Runs fn with console.error silenced (the paths under test log on purpose). */
async function quietly(fn) {
  const log = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  try {
    return { out: await fn(), lines };
  } finally {
    console.error = log;
  }
}

describe('fix round: notices to Carlos never land outside his own chats', () => {
  test('Carlos writes in a group: the group gets nothing; the confirmation goes to his own chats, decided as Ottis', async () => {
    const s = sendEnv();
    const ev = s.event('wa-message', { chat: WA.group, from: WA.carlos, body: 'Ottis, tell Fake Client the fake invoice is ready' });
    const out = await s.call('send_message', { chat_id: 'chat:fake-client', text: 'The fake invoice is ready.' }, ev);
    assert.equal(ok(out).status, 'sent');
    assert.equal(s.sent().filter((x) => x.chat === WA.group).length, 0, 'nothing in the group');
    const [send, ...confirms] = s.sent();
    assert.equal(send.chat, WA.client);
    assert.deepEqual(confirms.map((x) => x.chat), [WA.carlos, WA.carlos2]);
    assert.equal(confirms[0].text, 'Sent to Fake Client DM: The fake invoice is ready.\n\n— Ottis');
    const [n] = out.action().notices;
    assert.deepEqual([n.kind, n.status, n.ruleId], ['confirm', 'sent', 'rule:send.reach-carlos']);
    assert.equal(out.action().messageCount, 1, "a confirmation is not the model's send");
  });

  test('under a talk event the confirmation goes to the talk thread; none for a send to his own chat', async () => {
    const s = sendEnv({ docs: docsWith({ rules: { 'rule:send.carlos-session': { obligations: [{ kind: 'confirm-to-carlos' }] } } }) });
    const talk = s.event('carlos-session', { body: 'Ottis, tell Fake Tester the fake meeting moved' });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'The fake meeting moved to Friday.' }, talk)).status, 'sent');
    assert.deepEqual(s.sent().map((x) => x.chat), [WA.tester]);
    const [line] = s.talk();
    assert.deepEqual([line.kind, line.text, line.userId], ['notice', 'Sent to Fake Tester DM: The fake meeting moved to Friday.', TOOLS_TALK_AUTHOR]);
    const own = await s.call('send_message', { chat_id: 'chat:fake-owner-second', text: 'A note to myself.' }, talk);
    assert.equal(ok(own).status, 'sent');
    assert.equal(s.talk().length, 1, 'no confirmation of a send to his own chat');
  });

  test('notify-carlos on a route: a delivery over a route with notifyCarlos tells him, decided as Ottis', async () => {
    const s = sendEnv({ docs: docsWith({ routes: { [ROUTE]: { notifyCarlos: true } } }) });
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const ev = partnerEvent(s, { body: 'The fake build is green.' });
    assert.deepEqual(ok(await s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev)), { status: 'sent' });
    assert.deepEqual(s.sent().map((x) => [x.chat, x.text]), [
      [WA.carlos, 'Relayed a message from Fake Group to fake-builder.\n\n— Ottis'],
      [WA.carlos2, 'Relayed a message from Fake Group to fake-builder.\n\n— Ottis'],
    ]);
  });

  test("a notice whose decision asks for what a notice cannot do is not sent, and is logged", async () => {
    const reach = sendPolicyDocs().rules.find((r) => r._id === 'rule:send.reach-carlos');
    const s = sendEnv({ docs: docsWith({ rules: { 'rule:send.reach-carlos': { obligations: [...reach.obligations, { kind: 'confirm-to-carlos' }] } } }) });
    const ev = partnerEvent(s, { body: 'The fake build is red.' });
    const { out, lines } = await quietly(() => s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev));
    assert.deepEqual(ok(out), { status: 'held', until: null });
    assert.equal(s.wa.sends.length, 0);
    assert.deepEqual(out.action().notices.map((n) => [n.kind, n.status]), [['notify', 'refused']]);
    assert.match(lines.join('\n'), /notice to Carlos was not sent/);
  });
});

describe('fix round: obligations and holds', () => {
  test('the Stop switch holds a relay to a session too, in code, with what deciding it again needs', async () => {
    const s = sendEnv({ running: false });
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const ev = partnerEvent(s, { body: 'The fake build is green.' });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev);
    assert.deepEqual(ok(out), { status: 'held', until: null });
    const a = out.action();
    assert.deepEqual([a.status, a.reason, a.proposed.to.id, a.proposed.from.messageId], ['held', 'ottis-down', 'session:fake-builder', ev.key]);
    assert.deepEqual([out.audit.verdict, out.audit.obligations], ['deny', ['hold']]);
    assert.equal(s.inbox().length, 0);
  });

  test("sign-relay only for Carlos's own relay", async () => {
    const s = sendEnv({ docs: docsWith({ rules: { 'rule:relay.route-in': { obligations: [{ kind: 'verbatim' }, { kind: 'sign-relay' }] } } }) });
    await markInboxRead(s.db, 'session:fake-builder', NOW);
    const ev = partnerEvent(s, { body: 'The fake build is green.' });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: ev.key, to: 'session:fake-builder' }, ev);
    assert.match(err(out).message, /sign this relay as Carlos/);
    assert.equal(s.inbox().length, 0);
  });

  test('both-carlos-numbers only for one of his own chats', async () => {
    const s = sendEnv({ docs: docsWith({ rules: { 'rule:send.ottis-answers': { obligations: [{ kind: 'both-carlos-numbers' }] } } }) });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'On it.' }, partnerEvent(s));
    assert.match(err(out).message, /both of Carlos/);
    assert.equal(s.wa.sends.length, 0);
  });

  test('a relay of a message from nobody known is refused; media never goes to a no-leak chat', async () => {
    const s = sendEnv({ wrapOpenwa: (o) => ({ ...o, messages: async (chat, opts) => (await o.messages(chat, opts)).map((m) => ({ ...m, sender: null, fromMe: false })) }) });
    const m = s.message(WA.group, { body: 'Who wrote this?' });
    const ev = carlosEvent(s, 'Ottis, forward that to Fake Tester', { seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    assert.deepEqual(err(await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'chat:fake-tester' }, ev)), { error: 'not-allowed', message: 'Not allowed: unknown-sender.' });
    const t = sendEnv();
    const pic = t.message(WA.group, { body: '', media: { bytes: new Uint8Array([1, 2, 3]), mime: 'image/png' } });
    const ev2 = carlosEvent(t, 'Ottis, send that photo to Fake Client', { seenMore: [{ id: pic.key, chatId: 'chat:fake-group' }] });
    assert.equal(err(await t.call('relay', { from_chat: 'chat:fake-group', message_id: pic.key, to: 'chat:fake-client' }, ev2)).error, 'no-leak');
    assert.equal(s.wa.sends.length + t.wa.sends.length, 0);
  });

  test('the route-out signature, and a text too long once signed', async () => {
    const s = sendEnv({ docs: docsWith({ routes: { [ROUTE]: { direction: 'both', out: 'Build news, signed.', signature: '— Fake Builder, via Ottis' } } }) });
    s.clock.now = new Date('2026-12-10T04:30:00Z'); // 23:30 local: held
    const ev = partnerEvent(s);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'The fake build is green.' }, ev, { toolUseId: 'toolu_held1' })).status, 'held');
    // As a route's session would have left it: its kept identity is the session's.
    s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_held1').actingAs = { identity: { channel: 'a2a', name: 'fake-builder' } };
    s.clock.now = new Date('2026-12-10T13:10:00Z'); // 08:10 local
    const out = await s.again(ev, 'toolu_held1', { mode: 'original' });
    assert.equal(ok(out).status, 'sent');
    assert.equal(out.audit.ruleId, 'rule:send.route-out');
    assert.equal(s.sent()[0].text, 'The fake build is green.\n\n— Fake Builder, via Ottis');
    const r = sendEnv();
    const remind = r.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const long = `Reminder: ${'the fake list is long '.repeat(200)}`.slice(0, 4090);
    assert.match(err(await r.call('send_message', { chat_id: 'chat:fake-owner-main', text: long }, remind)).message, /too long once signed/);
    assert.equal(r.wa.sends.length, 0);
  });

  test('a question target is not used up by a refusal after the guard', async () => {
    const s = sendEnv();
    s.mem.docs('ottistools_questions').push({ _id: 'q:fake-3', ref: 'KTRX', status: 'open', at: NOW, targetChatId: 'chat:fake-tester' });
    const ev = carlosEvent(s, 'yes', { links: { questionId: 'q:fake-3' } });
    // What intake's match left: an answer naming the question by its ref, so its target counts.
    s.mem.docs('ottistools_actions').push({ _id: `code:answer:${ev.id}`, eventId: ev.id, toolUseId: 'code:answer', questionId: 'q:fake-3', by: 'ref' });
    const code = String((Date.now() % 900000) + 100000);
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-tester', text: `The code is ${code}` }, ev)).error, 'not-allowed');
    assert.equal(s.mem.docs('ottistools_questions')[0].targetUsedBy, undefined, 'still unused');
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Carlos says yes.' }, ev)).status, 'sent');
    assert.equal(s.mem.docs('ottistools_questions')[0].targetUsedBy.eventId, ev.id);
  });

  test('session-request: no recipient at all', async () => {
    const s = sendEnv();
    const ev = s.event('session-request', {});
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Hello.' }, ev)).error, 'recipient-not-allowed');
    assert.equal(s.wa.sends.length, 0);
  });

  test("the onAsk hook's throw propagates: the call may have acted", async () => {
    const s = sendEnv({
      onAsk: async () => {
        throw new Error('fake hook down');
      },
    });
    await assert.rejects(s.call('send_message', { chat_id: 'chat:fake-group', text: 'Shall I check it?' }, partnerEvent(s, { addressed: false })), /fake hook down/);
    assert.equal(s.mem.docs('ottistools_actions').at(-1).status, 'asking');
  });
});

describe('fix round: limits and deciding again', () => {
  test('the hourly cap counts messages: both numbers are two', async () => {
    const at = (s, n) => s.mem.docs('ottistools_actions').push({ _id: new ObjectId(), eventId: 'evt:20261209-fakeother1', toolUseId: 'toolu_other', status: 'sent', channel: 'whatsapp', chatId: 'chat:fake-other', messageCount: n, at: NOW, limitAt: NOW });
    const over = sendEnv();
    at(over, 39);
    const r1 = over.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    assert.equal(err(await over.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: the fake bill.' }, r1)).error, 'rate-limited');
    const fits = sendEnv();
    at(fits, 38);
    const r2 = fits.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await fits.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: the fake bill.' }, r2);
    assert.equal(ok(out).message_ids.length, 2);
    assert.equal(out.action().messageCount, 2);
  });

  test('a chat outside the directory keys its windows by its WhatsApp id, never by the per-event ref', async () => {
    const s = sendEnv({ onAsk: async () => ({ status: 'awaiting_approval', approvalId: 'fake-approval-2' }) });
    const ev1 = carlosEvent(s, 'Ottis, post the fake menu there', { seenChats: [{ ref: 'ref:aaaaaaaaaaaa', waId: WA.offList }] });
    const first = await s.call('send_message', { chat_id: 'ref:aaaaaaaaaaaa', text: 'The fake menu.' }, ev1);
    assert.equal(ok(first).status, 'awaiting_approval');
    const ev2 = carlosEvent(s, 'Ottis, post the fake menu there', { seenChats: [{ ref: 'ref:bbbbbbbbbbbb', waId: WA.offList }] });
    assert.equal(err(await s.call('send_message', { chat_id: 'ref:bbbbbbbbbbbb', text: 'The fake menu.' }, ev2)).error, 'duplicate');
    const a = first.action();
    assert.match(a.chatId, /^wa:[0-9a-f]{32}$/);
    assert.equal(a.ref, 'ref:aaaaaaaaaaaa');
    // Only the kept acting identity (redecide's, never shown) may hold one: the sender's, as resolveActor takes it.
    const { actingAs, ...rest } = a;
    assert.equal(actingAs.identity.channel, 'whatsapp');
    assert.ok(!JSON.stringify(rest).includes('@'), 'no WhatsApp id anywhere else on the action');
  });

  test('redecide: a held reply released as Ottis goes out once; a second release does nothing', async () => {
    const s = sendEnv();
    s.clock.now = new Date('2026-12-10T04:30:00Z');
    const ev = partnerEvent(s);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Checked: all fine.', reply_to_id: ev.key }, ev, { toolUseId: 'toolu_held2' })).status, 'held');
    s.clock.now = new Date('2026-12-10T13:01:00Z');
    const original = { mode: 'original' };
    assert.deepEqual(s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_held2').actingAs, { identity: { channel: 'system', sessionId: 'session:ottis' }, replyToAddressed: true });
    const [out, again] = await Promise.all([s.again(ev, 'toolu_held2', original), s.again(ev, 'toolu_held2', original)]);
    assert.deepEqual([out.result.content.status ?? out.result.content.error, again.result.content.status ?? again.result.content.error].sort(), ['sent', 'unavailable']);
    assert.deepEqual([s.sent().length, s.sent()[0].quotedKey], [1, ev.key]);
    assert.deepEqual([out.action().status, out.audit.ruleId ?? again.audit.ruleId], ['sent', 'rule:send.ottis-answers']);
  });
});

describe('fix round: the unknown-outcome check', () => {
  const sweepOf = (s, db = () => s.db) =>
    createSendSweep({
      db,
      openwa: s.openwa,
      raise: async (type, ids) => {
        s.alerts.push({ type, ids });
        return true;
      },
      directory: () => s.dir,
      now: () => s.clock.now,
    });

  test("a notice's unknown send is checked once too, and never changes the action's status", async () => {
    const s = sendEnv({
      wrapOpenwa: (o) => ({
        ...o,
        sendText: async (chat, text, opts) => {
          const r = await o.sendText(chat, text, opts);
          return chat === WA.carlos2 ? { status: 'unknown' } : r;
        },
      }),
    });
    const ev = s.event('wa-message', { chat: WA.group, from: WA.carlos, body: 'Ottis, tell Fake Client the fake invoice is ready' });
    const out = await s.call('send_message', { chat_id: 'chat:fake-client', text: 'The fake invoice is ready.' }, ev);
    assert.equal(ok(out).status, 'sent');
    assert.ok(out.action().checkAt instanceof Date);
    s.clock.now = new Date(NOW.getTime() + 31_000);
    assert.equal(await sweepOf(s).runOnce(), 1);
    const a = out.action();
    assert.deepEqual([a.status, a.notices[0].status, a.notices[0].sends.map((x) => x.status), a.checkAt], ['sent', 'sent', ['sent', 'sent'], null]);
    assert.equal(s.wa.sends.length, 3, 'nothing sent again');
  });

  test('OpenWA cannot be read: the outcome stays unknown and tools.send-unknown is raised', async () => {
    const s = sendEnv({
      wrapOpenwa: (o) => ({
        ...o,
        sendText: async () => ({ status: 'unknown' }),
        messages: async () => {
          throw new Error('fake OpenWA down');
        },
      }),
    });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Lost?' }, partnerEvent(s));
    s.clock.now = new Date(NOW.getTime() + 31_000);
    assert.equal(await sweepOf(s).runOnce(), 1);
    const a = out.action();
    assert.deepEqual([a.status, a.sends[0].status, a.sends[0].checked, a.checkAt], ['unknown', 'unknown', true, null]);
    assert.deepEqual(s.alerts, [{ type: 'tools.send-unknown', ids: { kind: 'send_message', count: 1 } }]);
  });

  test('a database failure mid-check puts the check back for a later pass, and raises', async () => {
    const s = sendEnv();
    s.wa.failNext({ mode: 'after' });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Maybe.' }, partnerEvent(s));
    const due = out.action().checkAt;
    let writes = 0;
    const flaky = () => ({
      collection: (name) => {
        const c = s.db.collection(name);
        if (name !== 'ottistools_actions') return c;
        return {
          ...c,
          updateOne: async (f, u, o) => {
            writes += 1;
            if (writes === 2) throw Object.assign(new Error('fake db down'), { name: 'MongoNetworkError' });
            return c.updateOne(f, u, o);
          },
        };
      },
    });
    s.clock.now = new Date(NOW.getTime() + 31_000);
    const { out: n } = await quietly(() => sweepOf(s, flaky).runOnce());
    assert.equal(n, 0);
    assert.deepEqual([out.action().checkAt, out.action().status], [due, 'unknown'], 'put back as it was');
    assert.deepEqual(s.alerts, [{ type: 'tools.send-unknown', ids: { kind: 'check', count: 1 } }]);
    assert.equal(await sweepOf(s).runOnce(), 1);
    assert.equal(out.action().status, 'sent');
  });
});

describe('last fixes: holds use up a question target; who may decide again', () => {
  test("a hold uses up the question's target: Carlos answers at 23:00, the second send is refused, not held", async () => {
    const s = sendEnv();
    s.clock.now = new Date('2026-12-10T04:00:00Z'); // 23:00 local: quiet hours hold
    s.mem.docs('ottistools_questions').push({ _id: 'q:fake-4', ref: 'KTRY', status: 'open', at: s.clock.now, targetChatId: 'chat:fake-tester' });
    const ev = carlosEvent(s, 'yes', { links: { questionId: 'q:fake-4' } });
    // What intake's match left: an answer naming the question by its ref, so its target counts.
    s.mem.docs('ottistools_actions').push({ _id: `code:answer:${ev.id}`, eventId: ev.id, toolUseId: 'code:answer', questionId: 'q:fake-4', by: 'ref' });
    const one = await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'Carlos says yes.' }, ev, { toolUseId: 'toolu_q1' });
    assert.deepEqual(ok(one), { status: 'held', until: '2026-12-10T13:00:00.000Z' });
    assert.equal(s.mem.docs('ottistools_questions')[0].targetUsedBy.toolUseId, 'toolu_q1');
    assert.equal(err(await s.call('send_message', { chat_id: 'chat:fake-tester', text: 'And once more.' }, ev, { toolUseId: 'toolu_q2' })).error, 'recipient-not-allowed');
    s.clock.now = new Date('2026-12-10T13:05:00Z');
    assert.equal(ok(await s.again(ev, 'toolu_q1', { mode: 'original' })).status, 'sent');
    assert.equal(err(await s.again(ev, 'toolu_q2', { mode: 'original' })).error, 'unavailable', 'the refused one is not waiting');
    assert.equal(s.sent().filter((x) => x.chat === WA.tester).length, 1, 'one delivery');
  });

  test("Carlos's yes to the question this action asked: decided as him; another question's id is refused", async () => {
    const s = sendEnv({ onAsk: async () => ({ status: 'asked_carlos', questionId: 'q:fake-5' }) });
    const ev = partnerEvent(s, { addressed: false });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice.' }, ev, { toolUseId: 'toolu_ask1' })).status, 'asked_carlos');
    assert.deepEqual(err(await s.again(ev, 'toolu_ask1', { mode: 'carlos', questionId: 'q:fake-other' })), { error: 'not-allowed', message: 'Not allowed: that is not who may decide this action again; nothing was done.' });
    assert.equal(err(await s.again(ev, 'toolu_ask1', { mode: 'original' })).error, 'not-allowed', 'original is only for a held action');
    const out = await s.again(ev, 'toolu_ask1', { mode: 'carlos', questionId: 'q:fake-5' });
    assert.equal(ok(out).status, 'sent');
    assert.deepEqual([out.audit.actor.trust, out.audit.ruleId], ['carlos-whatsapp', 'rule:send.carlos-whatsapp']);
    assert.deepEqual(s.sent().map((x) => x.chat), [WA.group, WA.carlos, WA.carlos2], 'the send, then his confirmation in his own chats');
  });

  test("Carlos's approval in the panel decides as his session; anything else is refused", async () => {
    const s = sendEnv({ onAsk: async () => ({ status: 'awaiting_approval', approvalId: 'fake-approval-6' }) });
    const ev = carlosEvent(s, 'Ottis, post it there', { seenChats: [{ ref: 'ref:cccccccccccc', waId: WA.offList }] });
    assert.equal(ok(await s.call('send_message', { chat_id: 'ref:cccccccccccc', text: 'The fake menu is ready.' }, ev, { toolUseId: 'toolu_appr1' })).status, 'awaiting_approval');
    for (const as of [{ mode: 'carlos' }, { mode: 'carlos', approvalId: 'fake-approval-x' }, { mode: 'carlos', questionId: 'fake-approval-6' }, { mode: 'session' }, { channel: 'session' }, null])
      assert.equal(err(await s.again(ev, 'toolu_appr1', as)).error, 'not-allowed', JSON.stringify(as));
    // As the panel leaves it after the TOTP (inserted pending): approved, for this action.
    const action = s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_appr1');
    s.mem.docs('ottistools_approvals').push({ _id: 'fake-approval-6', actionId: action._id.toHexString(), status: 'approved', at: NOW, approvedBy: s.carlosUser.toHexString(), approvedAt: s.clock.now });
    const out = await s.again(ev, 'toolu_appr1', { mode: 'carlos', approvalId: 'fake-approval-6' });
    assert.equal(ok(out).status, 'sent');
    assert.deepEqual([out.audit.actor.trust, s.sent()[0].chat], ['carlos-session', WA.offList]);
    assert.equal(s.mem.docs('ottistools_approvals')[0].status, 'executed');
  });

  test("an action whose tool does not match its proposed one is not decided again", async () => {
    const s = sendEnv();
    s.clock.now = new Date('2026-12-10T04:30:00Z');
    const ev = partnerEvent(s);
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Later.' }, ev, { toolUseId: 'toolu_mix' })).status, 'held');
    s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_mix').tool = 'relay';
    s.clock.now = new Date('2026-12-10T13:05:00Z');
    assert.equal(err(await s.again(ev, 'toolu_mix', { mode: 'original' })).error, 'unavailable');
    assert.equal(s.wa.sends.length, 0);
  });
});
