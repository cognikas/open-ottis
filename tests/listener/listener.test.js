// The listener core, offline: frames, the shared admit function, the loop. Fake chats, ids and numbers only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { admit } from '../../harness/listener/admit.js';
import { messageFromFrame } from '../../harness/listener/frames.js';
import { createListener } from '../../harness/listener/listener.js';
import { messageKey } from '../../rules/index.js';
import { directory, ruleset, waMsg, WA } from '../tools/events-helpers.js';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const secs = (d) => Math.floor(d.getTime() / 1000);
const policy = () => ({ ruleset: ruleset(), directory: directory() });
const frame = (data, event = 'message.received') => ({ type: 'event', payload: { event, data } });
const good = (over) => waMsg({ chat: WA.passallGroup, ts: secs(NOW) - 5, ...over });
async function* of(...items) { yield* items; }

test('frames: a received chat message is read, everything else is null', () => {
  const m = good();
  assert.deepEqual(messageFromFrame(frame(m)).msg, m);
  assert.equal(messageFromFrame(frame(m, 'message.sent')), null);
  assert.equal(messageFromFrame({ type: 'subscribed' }), null);
  assert.equal(messageFromFrame({ type: 'event', payload: { event: 'message.received' } }), null);
  for (const bad of [null, undefined, 'x', 7, [], { type: 'event' }, { type: 'event', payload: null }]) assert.equal(messageFromFrame(bad), null);
});

test('frames: malformed messages are null', () => {
  assert.equal(messageFromFrame(frame(good({ id: 'nokey' }))), null);
  assert.equal(messageFromFrame(frame(good({ chatId: 'status@broadcast', from: 'status@broadcast' }))), null);
  assert.equal(messageFromFrame(frame(good({ author: 'not an id' }))), null);
  assert.equal(messageFromFrame(frame({ ...good(), id: undefined })), null);
});

test('frames: fromMe is carried to the gate, and unknown fields are dropped', () => {
  const { msg: m } = messageFromFrame(frame(good({ fromMe: true, to: WA.passallGroup, source: 'injector', status: 'done', kind: 'x' })));
  assert.equal(m.fromMe, true);
  for (const k of ['source', 'status', 'kind']) assert.equal(Object.hasOwn(m, k), false);
});

test('admit: a woken message gives the injector doc, with the source asked for', () => {
  const msg = good();
  const r = admit({ msg }, policy(), { now: NOW, source: 'listener' });
  assert.equal(r.woken, true);
  assert.deepEqual(Object.keys(r.doc), ['_id', 'kind', 'source', 'at', 'expiresAt', 'dedupeKey', 'raw', 'status']);
  assert.equal(r.doc.kind, 'wa-message');
  assert.equal(r.doc.source, 'listener');
  assert.equal(r.doc.status, 'new');
  assert.equal(r.doc.at.getTime(), msg.timestamp * 1000);
  const j = admit({ msg }, policy(), { now: NOW, source: 'injector' });
  assert.equal(j.doc.source, 'injector');
  assert.deepEqual({ ...j.doc, source: 'listener', _id: r.doc._id }, r.doc);
  assert.throws(() => admit({ msg }, policy(), { now: NOW, source: 'other' }), /source/);
});

test('admit: no timestamp means now plus the index in ms', () => {
  const msg = waMsg({ chat: WA.passallGroup });
  const r = admit({ msg }, policy(), { now: NOW, source: 'injector', index: 7 });
  assert.equal(r.doc.at.getTime(), NOW.getTime() + 7);
});

test('admit: refusals keep the injector outcomes', () => {
  assert.deepEqual(admit(null, policy(), { now: NOW, source: 'injector' }), { woken: false, step: 'input', ruleId: null, reason: 'not-a-message' });
  assert.deepEqual(admit({ msg: {} }, policy(), { now: NOW, source: 'injector' }), { woken: false, step: 'input', ruleId: null, reason: 'no-id-chat-or-sender' });
  const un = admit({ msg: good({ chat: WA.unlisted }) }, policy(), { now: NOW, source: 'injector' });
  assert.equal(un.woken, false);
  assert.equal(un.step, 'wake');
  assert.equal('doc' in un, false);
  const paused = admit({ msg: good(), paused: true }, policy(), { now: NOW, source: 'injector' });
  assert.equal(paused.woken, false);
  assert.equal(paused.step, 'deliver');
});

test('smuggling: nothing in a frame sets source, status, kind, links, actor, addressed, view or a seal', async () => {
  const evil = good({ source: 'injector', status: 'done', kind: 'peer-message', links: ['x'], actor: { trust: 'carlos-whatsapp' }, addressed: true, view: 'v', seal: 's', sealedAt: 1, _id: 'evil', at: 'x', expiresAt: 'x', dedupeKey: 'evil', raw: { chat: 'evil' } });
  const docs = [];
  const l = createListener({ frames: of(frame(evil)), loadPolicy: async () => policy(), sentKeys: async () => [], insert: async (d) => void docs.push(d), now: () => NOW });
  await l.run();
  assert.equal(docs.length, 1);
  const d = docs[0];
  assert.deepEqual(Object.keys(d), ['_id', 'kind', 'source', 'at', 'expiresAt', 'dedupeKey', 'raw', 'status']);
  assert.equal(d.source, 'listener');
  assert.equal(d.status, 'new');
  assert.equal(d.kind, 'wa-message');
  assert.notEqual(d._id, 'evil');
  assert.notEqual(d.dedupeKey, 'evil');
  assert.equal(d.raw.chat, WA.passallGroup);
  assert.deepEqual(Object.keys(d.raw).sort(), ['body', 'chat', 'fromMe', 'id', 'isForwarded', 'mentions', 'quoted', 'sender', 'timestamp', 'type']);
});

test('listener: frames in order, own echoes skipped, others counted, a duplicate is not thrown', async () => {
  const a = good();
  const own = good({ fromMe: true });
  const dup = good();
  const seen = [];
  const log = [];
  const l = createListener({
    frames: of(frame(a), frame(own), { type: 'subscribed' }, frame(good(), 'message.sent'), frame(dup), frame(dup), frame(good({ chat: WA.unlisted }))),
    loadPolicy: async () => policy(),
    sentKeys: async () => [messageKey(own.id)],
    insert: async (d) => {
      if (seen.includes(d.dedupeKey)) throw Object.assign(new Error('dup'), { code: 11000 });
      seen.push(d.dedupeKey);
    },
    log: (x) => log.push(x),
    now: () => NOW,
  });
  const c = await l.run();
  assert.deepEqual(c, { frames: 7, ignored: 2, ownEchoes: 1, notWoken: 1, inserted: 2, duplicates: 1, errors: 0 });
});

test('listener: one bad frame or failing dependency never stops it', async () => {
  let n = 0;
  const l = createListener({
    frames: of(frame(good()), frame(good()), frame(good()), frame(good())),
    loadPolicy: async () => policy(),
    sentKeys: async () => {
      n += 1;
      if (n === 1) throw new Error('sent keys down');
      return [];
    },
    insert: async () => {
      if (n === 2) throw Object.assign(new Error('boom'), { code: 8 });
    },
    log: () => { throw new Error('log down'); },
    now: () => NOW,
  });
  const c = await l.run();
  assert.equal(c.frames, 4);
  assert.equal(c.errors, 2);
  assert.equal(c.inserted, 2);
});

test('listener: logs hold ids, codes and reasons, never text or numbers', async () => {
  const secret = 'the fake secret invoice number 4242';
  const log = [];
  const l = createListener({
    frames: of(frame(good({ body: secret })), frame(good({ body: secret, chat: WA.unlisted })), frame(good({ body: secret }), 'message.sent'), frame(good({ body: secret })), 'junk'),
    loadPolicy: async () => policy(),
    sentKeys: async () => [],
    insert: async (d) => {
      if (log.length > 2) throw Object.assign(new Error(`failed on ${d.raw.body} ${d.raw.sender}`), { code: 11000 });
    },
    log: (x) => log.push(x),
    now: () => NOW,
  });
  await l.run();
  const text = JSON.stringify(log);
  assert.ok(log.length >= 3);
  for (const bad of [secret, '4242', 'invoice', WA.partner, WA.passallGroup, WA.unlisted, '@lid', '@g.us']) assert.equal(text.includes(bad), false, bad);
});

test('timestamps: ms and seconds both give seconds; zero, negative, NaN give none; the future is now', () => {
  const sec = secs(NOW) - 5;
  const at = (ts) => admit({ msg: good({ timestamp: ts }) }, policy(), { now: NOW, source: 'listener' });
  assert.equal(at(sec).doc.raw.timestamp, sec);
  assert.equal(at(sec * 1000 + 123).doc.raw.timestamp, sec);
  assert.equal(at(sec * 1000).doc.at.getTime(), sec * 1000);
  for (const bad of [0, -5, NaN, Infinity]) {
    const r = at(bad);
    assert.equal(r.doc.raw.timestamp, null);
    assert.equal(r.doc.at.getTime(), NOW.getTime());
  }
  assert.equal(at(secs(NOW) + 3600).doc.at.getTime(), NOW.getTime());
  assert.equal(at(secs(NOW) + 3600 * 24 * 365 * 1000).doc.at.getTime(), NOW.getTime());
  assert.equal(at(secs(NOW) + 60).doc.at.getTime(), (secs(NOW) + 60) * 1000);
});

test('one chat rule: a string fromMe does not move the chat that sentKeys and state are asked for', async () => {
  const asked = [];
  const l = createListener({
    frames: of(frame(good({ fromMe: 'true', to: WA.unlisted, from: WA.passallGroup, chatId: undefined }))),
    loadPolicy: async () => policy(),
    sentKeys: async (c) => (asked.push(['sent', c]), []),
    state: async (c, s) => (asked.push(['state', c, s]), {}),
    insert: async (d) => asked.push(['insert', d.raw.chat]),
    now: () => NOW,
  });
  await l.run();
  for (const a of asked) assert.equal(a[1], WA.passallGroup);
  assert.equal(asked.length, 3);
});

test('own echo needs fromMe true', async () => {
  const m = good({ fromMe: false });
  const l = createListener({ frames: of(frame(m)), loadPolicy: async () => policy(), sentKeys: async () => [messageKey(m.id)], insert: async () => {}, now: () => NOW });
  assert.equal((await l.run()).ownEchoes, 0);
});

test('logs: a reason templated from the frame is not logged', async () => {
  const log = [];
  const type = ['5199', '9888', '777'].join('');
  const l = createListener({
    frames: of(frame(good({ type, body: '' }))),
    loadPolicy: async () => policy(),
    sentKeys: async () => [],
    insert: async () => {},
    log: (x) => log.push(x),
    now: () => NOW,
  });
  await l.run();
  assert.ok(log.length >= 1);
  const text = JSON.stringify(log);
  assert.equal(text.includes(type), false);
  assert.doesNotMatch(text, /\d{7,}/);
});

test('mentions: the live name mentionedIds is read', () => {
  const { raw } = messageFromFrame(frame(good({ mentionedJidList: undefined, mentionedIds: [WA.ottis] })));
  assert.deepEqual(raw.mentions, [WA.ottis]);
});
