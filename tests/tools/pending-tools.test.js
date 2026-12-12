// add_pending and update_pending: who may call, the verbatim quote check, one open item per person and summary,
// closing only under the owner's events. Offline, in-memory Mongo. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { toolEnv, WA } from './pending-helpers.js';

const err = (out) => (out.result.is_error ? out.result.content : null);
const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
const BODY = 'Ottis,   please ask Carlos\nif he can call the fake plumber back tomorrow';
const partner = (s, more = {}) => s.event('wa-message', { chat: WA.group, from: WA.partner, body: BODY, ...more });
const carlos = (s) => s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'what is pending?' });

describe('add_pending', () => {
  test('adds an item from the event: chat and person from the event, the quote verbatim', async () => {
    const s = toolEnv();
    const out = await s.run('add_pending', { summary: 'Call the fake plumber back', reason_quote: 'can call the fake plumber back' }, partner(s));
    const c = ok(out);
    assert.match(c.pending_id, /^pend:[A-Za-z0-9_-]+$/);
    assert.equal(c.status, 'added');
    assert.deepEqual(Object.keys(c).sort(), ['pending_id', 'status'], 'ids only');
    const [p] = s.pending();
    assert.deepEqual([p.chatId, p.personId, p.status, p.reasons], ['chat:fake-group', 'person:fake-partner', 'open', ['can call the fake plumber back']]);
    assert.equal(out.audit.targetChatId, 'chat:fake-group');
  });

  test('the quote may differ in whitespace and Unicode form only; the view text counts too', async () => {
    const s = toolEnv();
    ok(await s.run('add_pending', { summary: 'One', reason_quote: 'ask Carlos if he can' }, partner(s)));
    ok(await s.run('add_pending', { summary: 'Two', reason_quote: 'please ask   Carlos\n\nif he can call' }, partner(s)));
    const ev = partner(s, { body: 'Café at the @ownerid place, ask Carlos' });
    ev.doc.view.message.text = 'Café at the @Fake Owner place, ask Carlos';
    ok(await s.run('add_pending', { summary: 'Three', reason_quote: 'Café at the @Fake Owner place' }, ev), 'the text the model saw');
    ok(await s.run('add_pending', { summary: 'Four', reason_quote: 'Café at the' }, ev), 'NFC against the raw body');
  });

  test('a quote that is not in the message is refused, and so is the quoted message of someone else', async () => {
    const s = toolEnv();
    const ev = partner(s);
    assert.equal(err(await s.run('add_pending', { summary: 'X', reason_quote: 'call the real plumber back' }, ev)).error, 'invalid-input');
    assert.equal(err(await s.run('add_pending', { summary: 'X', reason_quote: 'CALL THE FAKE PLUMBER BACK' }, ev)).error, 'invalid-input', 'case is not folded');
    ev.doc.raw.quoted = { id: 'q', body: 'a text only someone else wrote', author: WA.tester };
    ev.doc.view.message.quoted = { id: 'q', text: 'a text only someone else wrote', from: 'Fake Tester' };
    assert.equal(err(await s.run('add_pending', { summary: 'X', reason_quote: 'a text only someone else wrote' }, ev)).error, 'invalid-input');
    assert.equal(s.pending().length, 0);
  });

  test("not under Carlos's events, nor non-WhatsApp events", async () => {
    const s = toolEnv();
    const c = carlos(s);
    assert.equal(err(await s.run('add_pending', { summary: 'X', reason_quote: 'what is pending?' }, c)).error, 'not-allowed');
    const r = s.event('reminder', { chat: 'chat:fake-group', addressed: true });
    assert.equal(err(await s.run('add_pending', { summary: 'X', reason_quote: 'anything at all here' }, r)).error, 'not-allowed');
    assert.equal(s.pending().length, 0);
  });

  test('a repeat (same person and summary, folded) adds its reason to the open item', async () => {
    const s = toolEnv();
    const a = ok(await s.run('add_pending', { summary: 'Call the fake plumber', reason_quote: 'ask Carlos if he can' }, partner(s)));
    const b = ok(await s.run('add_pending', { summary: '  call  the fake plumber ', reason_quote: 'back tomorrow' }, partner(s)));
    assert.deepEqual([b.status, b.pending_id], ['updated', a.pending_id]);
    assert.deepEqual(s.pending().length, 1);
    assert.deepEqual(s.pending()[0].reasons, ['ask Carlos if he can', 'back tomorrow']);
    ok(await s.run('add_pending', { summary: 'Call the fake plumber', reason_quote: 'back tomorrow' }, partner(s)));
    assert.equal(s.pending()[0].reasons.length, 2, 'the same reason is not added twice');
    // Another person's same summary is another item.
    const other = s.event('wa-message', { chat: WA.tester, from: WA.tester, body: 'please ask Carlos if he can call' });
    ok(await s.run('add_pending', { summary: 'Call the fake plumber', reason_quote: 'ask Carlos if he can' }, other));
    assert.equal(s.pending().length, 2);
  });
});

describe('update_pending', () => {
  async function item(s) {
    return ok(await s.run('add_pending', { summary: 'Call the fake plumber', reason_quote: 'ask Carlos if he can' }, partner(s))).pending_id;
  }

  test('a reason: in the item\'s chat, with the quote check', async () => {
    const s = toolEnv();
    const id = await item(s);
    assert.equal(ok(await s.run('update_pending', { pending_id: id, reason_quote: 'call the fake plumber back' }, partner(s))).status, 'updated');
    assert.deepEqual(s.pending()[0].reasons, ['ask Carlos if he can', 'call the fake plumber back']);
    assert.equal(err(await s.run('update_pending', { pending_id: id, reason_quote: 'something never written' }, partner(s))).error, 'invalid-input');
    const elsewhere = s.event('wa-message', { chat: WA.tester, from: WA.tester, body: 'please ask Carlos if he can call' });
    assert.equal(err(await s.run('update_pending', { pending_id: id, reason_quote: 'ask Carlos if he can' }, elsewhere)).error, 'not-allowed', 'another chat');
  });

  test("closing: only under Carlos's events, with closedBy; then it expires in 90 days", async () => {
    const s = toolEnv();
    const id = await item(s);
    assert.equal(err(await s.run('update_pending', { pending_id: id, closed_because: 'Carlos called him' }, partner(s))).error, 'not-allowed');
    assert.equal(s.pending()[0].status, 'open');
    const c = carlos(s);
    assert.deepEqual(ok(await s.run('update_pending', { pending_id: id, closed_because: 'Carlos called him' }, c)), { status: 'closed', pending_id: id });
    const p = s.pending()[0];
    assert.deepEqual([p.status, p.closedBecause, p.closedBy.eventId, p.closedBy.trust], ['closed', 'Carlos called him', c.id, 'carlos-whatsapp']);
    assert.equal(p.expiresAt.getTime() - p.closedAt.getTime(), 90 * 24 * 3600 * 1000);
    assert.equal(err(await s.run('update_pending', { pending_id: id, closed_because: 'again' }, c)).error, 'not-allowed', 'already closed');
  });

  test('at most 20 reasons; an item closed meanwhile is answered truthfully', async () => {
    const s = toolEnv();
    const id = await item(s);
    s.pending()[0].reasons = Array.from({ length: 20 }, (_, i) => `reason number ${i}`);
    const full = err(await s.run('update_pending', { pending_id: id, reason_quote: 'call the fake plumber back' }, partner(s)));
    assert.match(full.message, /20 reasons/);
    s.pending()[0].reasons = ['one'];
    // Closed between the read and the push: the update matches nothing.
    const real = s.mem.db.collection;
    s.mem.db.collection = (name) => {
      const c = real(name);
      return name !== 'ottistools_pending' ? c : { ...c, async updateOne(f, u) { s.pending()[0].status = 'closed'; return c.updateOne(f, u); } };
    };
    const gone = err(await s.run('update_pending', { pending_id: id, reason_quote: 'call the fake plumber back' }, partner(s)));
    assert.match(gone.message, /closed meanwhile/);
  });

  test('a reason and a close in one call, or an unknown item, are refused', async () => {
    const s = toolEnv();
    const id = await item(s);
    assert.equal(err(await s.run('update_pending', { pending_id: id, reason_quote: 'ask Carlos if he can', closed_because: 'done' }, carlos(s))).error, 'not-allowed');
    assert.equal(err(await s.run('update_pending', { pending_id: 'pend:nope', closed_because: 'done' }, carlos(s))).error, 'not-allowed');
  });
});
