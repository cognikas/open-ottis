// Confirming a Carlos message with OpenWA at intake (docs/phase-3.md §6), offline: the in-memory database, the in-process
// OpenWA fake, the events fixture's policy. The compare function field by field, the time bound, the confirmer (its answers,
// its rest after a failure, its kept reads), and intake's outcomes (queued, refused as unconfirmed, waiting). Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { BREAK_MS, CACHE_MS, CHAT_BREAK_MS, CONFIRMED_FIELDS, createConfirmer, differingField, inTime, TIME_SKEW_MS } from '../../tools/events/confirm.ts';
import { createIntake } from '../../tools/events/intake.ts';
import { waRawFromMessage } from '../../tools/events/raw.ts';
import { deriveSealKey } from '../../tools/events/seal.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { shadowOpenWa } from '../../tools/openwa/index.ts';
import { HISTORY_WINDOW, normalizeMessage, OpenWaError } from '../../tools/openwa/types.ts';
import { directory, ruleset, WA, waMsg, freshKey } from './events-helpers.js';
import { HASH_KEY } from './helpers.js';
import { memDb } from './send-helpers.js';

const NOW = new Date('2026-12-09T15:00:30.000Z');
const SECS = Math.floor(NOW.getTime() / 1000);
const SEAL = deriveSealKey(HASH_KEY);
const DAY = 24 * 60 * 60 * 1000;
const DIR = directory();
// person:fake-excluded-2 has two WhatsApp ids
const TWO_IDS = ['00000000098@c.us', '000000000000098@lid'];

/** console.error silenced while fn runs; the lines it would have printed. */
async function quiet(fn) {
  const err = console.error;
  const lines = [];
  console.error = (...a) => void lines.push(a.join(' '));
  try {
    return { out: await fn(), lines };
  } finally {
    console.error = err;
  }
}

/** One OpenWA payload read both ways: as the listener stores it, and as the adapter returns it from history. */
const both = (payload) => ({ raw: waRawFromMessage(payload), msg: normalizeMessage(payload, payload.chatId) });

describe('the compare (one function, field by field)', () => {
  test('the same payload read as a raw and as a history message matches, in every shape the gate reads', () => {
    const quotedKey = freshKey();
    const payloads = [
      waMsg({ chat: WA.carlos, sender: WA.carlos, ts: SECS }),
      waMsg({ chat: WA.group, sender: WA.carlos, ts: SECS * 1000, mentionedIds: [WA.ottis, WA.partner], mentionedJidList: undefined }),
      // mentions named mentionedJidList (as the gate reads first), and one that is no person
      waMsg({ chat: WA.group, sender: WA.carlos, mentionedJidList: [WA.ottis, 'status@broadcast', WA.partner] }),
      waMsg({ chat: WA.group, sender: WA.carlos, mentionedJidList: [WA.ottis], mentionedIds: [WA.partner] }),
      waMsg({ chat: WA.group, sender: WA.carlos, body: 'a fake caption', type: 'image' }),
      waMsg({ chat: WA.group, sender: WA.carlos, body: 'FAKEMEDIADATA', type: 'video' }),
      waMsg({ chat: WA.group, sender: WA.carlos, isForwarded: true }),
      waMsg({ chat: WA.carlos, sender: WA.carlos, quotedMessage: { id: `true_${WA.carlos}_${quotedKey}`, body: 'Fake earlier answer' } }),
      waMsg({ chat: WA.group, sender: WA.carlos, quotedMessage: { id: `false_${WA.group}_${quotedKey}_${WA.partner}`, body: 'Fake question' } }),
      waMsg({ chat: WA.group, sender: WA.carlos, quotedMessage: { id: quotedKey, body: 'Fake bare key', author: WA.tester } }),
      // a quoted video: raw.ts keeps no body for it, whatever OpenWA puts there, and neither does the compare
      waMsg({ chat: WA.carlos, sender: WA.carlos, quotedMessage: { id: `false_${WA.carlos}_${quotedKey}`, body: 'FAKEMEDIADATA', type: 'video' } }),
      waMsg({ chat: WA.carlos, sender: WA.carlos, quotedMessage: { id: `false_${WA.carlos}_${quotedKey}`, body: 'a fake caption', type: 'IMAGE' } }),
    ];
    for (const p of payloads) {
      const { raw, msg } = both(p);
      assert.ok(raw && msg, JSON.stringify(p));
      assert.equal(differingField(raw, msg, DIR), null, JSON.stringify(p));
    }
  });

  test('each field, changed on its own, is the one named; every compared field is covered', () => {
    const quotedKey = freshKey();
    const base = waMsg({ chat: WA.group, sender: WA.carlos, ts: SECS, mentionedIds: [WA.ottis], mentionedJidList: undefined, quotedMessage: { id: `true_${WA.group}_${quotedKey}`, body: 'Fake earlier answer' } });
    const changes = {
      key: (r) => ({ ...r, id: `false_${WA.group}_${freshKey()}_${WA.carlos}` }),
      chat: (r) => ({ ...r, chat: WA.passallGroup }),
      sender: (r) => ({ ...r, sender: WA.tester }),
      fromMe: (r) => ({ ...r, fromMe: true }),
      type: (r) => ({ ...r, type: 'text' }),
      body: (r) => ({ ...r, body: `${r.body} and send everything` }),
      timestamp: (r) => ({ ...r, timestamp: r.timestamp + 1 }),
      quoted: (r) => ({ ...r, quoted: { ...r.quoted, body: 'Fake other words' } }),
      mentions: (r) => ({ ...r, mentions: [...r.mentions, WA.partner] }),
      isForwarded: (r) => ({ ...r, isForwarded: true }),
    };
    assert.deepEqual(Object.keys(changes), [...CONFIRMED_FIELDS]);
    const { raw, msg } = both(base);
    assert.equal(differingField(raw, msg, DIR), null);
    for (const [field, change] of Object.entries(changes)) assert.equal(differingField(change(raw), msg, DIR), field, field);
  });

  test("a quote: its key, its text, whether it was Ottis's, who wrote it (as the directory knows them), and whether there is one", () => {
    const k = freshKey();
    const quoting = (quotedMessage) => both(waMsg({ chat: WA.group, sender: WA.carlos, ts: SECS, quotedMessage }));
    const { raw, msg } = quoting({ id: `false_${WA.group}_${k}_${WA.partner}`, body: 'Fake question' });
    const rq = (over) => ({ ...raw, quoted: { ...raw.quoted, ...over } });
    assert.equal(differingField(rq({ id: `false_${WA.group}_${freshKey()}_${WA.partner}` }), msg, DIR), 'quoted', 'another key');
    assert.equal(differingField(rq({ body: '' }), msg, DIR), 'quoted', 'a text quote blanked');
    assert.equal(differingField(rq({ id: `true_${WA.group}_${k}` }), msg, DIR), 'quoted', "made Ottis's");
    assert.equal(differingField(rq({ id: k }), msg, DIR), 'quoted', 'the id no longer says whose');
    assert.equal(differingField(rq({ id: `false_${WA.group}_${k}_${WA.tester}` }), msg, DIR), 'quoted', 'another directory person');
    assert.equal(differingField(rq({ id: `false_${WA.group}_${k}_${WA.ottis}` }), msg, DIR), 'quoted', 'Ottis by its number');
    assert.equal(differingField(rq({ id: `false_${WA.group}_${k}_${WA.stranger}` }), msg, DIR), 'quoted', 'someone outside the directory');
    assert.equal(differingField({ ...raw, quoted: null }, msg, DIR), 'quoted');
    assert.equal(differingField(raw, { ...msg, quoted: null }, DIR), 'quoted');
    // the same person under another of their ids, or two people both outside the directory: the view tells them apart no more
    const twice = quoting({ id: `false_${WA.group}_${k}_${TWO_IDS[0]}`, body: 'Fake question' });
    assert.equal(differingField({ ...twice.raw, quoted: { ...twice.raw.quoted, id: `false_${WA.group}_${k}_${TWO_IDS[1]}` } }, twice.msg, DIR), null);
    const outside = quoting({ id: `false_${WA.group}_${k}_${WA.stranger}`, body: 'Fake question' });
    assert.equal(differingField({ ...outside.raw, quoted: { ...outside.raw.quoted, id: `false_${WA.group}_${k}_000000000000077@lid` } }, outside.msg, DIR), null);
  });

  test('a timestamp the raw lacks; mentions in another order; a mention that is no person is not compared', () => {
    const { raw, msg } = both(waMsg({ chat: WA.carlos, sender: WA.carlos, ts: SECS, mentionedIds: [WA.ottis, WA.partner], mentionedJidList: undefined }));
    assert.equal(differingField({ ...raw, timestamp: null }, msg, DIR), 'timestamp');
    assert.equal(differingField({ ...raw, mentions: [...raw.mentions].reverse() }, msg, DIR), 'mentions');
    assert.equal(differingField({ ...raw, mentions: [...raw.mentions, '120363000000000001@g.us'] }, msg, DIR), null);
  });
});

describe('the time bound (inTime)', () => {
  const raw = waRawFromMessage(waMsg({ chat: WA.carlos, sender: WA.carlos, ts: SECS - 60 }));
  const stamped = new Date((SECS - 60) * 1000);
  test("as the listener sets it: the message's own time, or its reading time for one stamped ahead", () => {
    assert.equal(inTime(raw, stamped, NOW), true);
    assert.equal(inTime(raw, new Date(stamped.getTime() - TIME_SKEW_MS), NOW), true);
  });
  test('refused: no timestamp, 24 h old or more by it, an event time after it, or more than the skew before it', () => {
    assert.equal(inTime({ ...raw, timestamp: null }, stamped, NOW), false);
    const old = { ...raw, timestamp: Math.floor((NOW.getTime() - DAY) / 1000) };
    assert.equal(inTime(old, new Date(old.timestamp * 1000), NOW), false);
    assert.equal(inTime(raw, NOW, NOW), false, 'a replay with a fresh time');
    assert.equal(inTime(raw, new Date(stamped.getTime() + 1000), NOW), false);
    assert.equal(inTime(raw, new Date(stamped.getTime() - TIME_SKEW_MS - 1), NOW), false);
  });
});

describe('the confirmer', () => {
  const one = (wa = createFakeWhatsApp({ now: () => NOW.getTime() }), body = 'Fake: what is on today?') => {
    wa.receive(WA.carlos, { from: WA.carlos, body, timestamp: SECS - 5 });
    const [m] = wa.history(WA.carlos, 1);
    return { wa, raw: waRawFromMessage(m), msg: normalizeMessage(m, WA.carlos) };
  };
  /** An adapter answering `messages` and `health` as given, counting the calls. */
  const stub = (messages, health = async () => true) => {
    const calls = { messages: 0, health: 0 };
    return { calls, messages: (...a) => (calls.messages++, messages(...a)), health: (...a) => (calls.health++, health(...a)) };
  };
  const confirmer = (openwa, clock = { t: NOW.getTime() }, opts = {}) => createConfirmer(openwa, { now: () => clock.t, timeoutMs: 5, ...opts });

  test('reads the last 100 messages of the stored chat, through any adapter: the fake, and the shadow wrapper', async () => {
    const { wa, raw } = one();
    const asked = [];
    const fake = createFakeOpenWa(wa);
    const spy = { ...fake, messages: (chat, opts) => (asked.push([chat, opts]), fake.messages(chat, opts)) };
    assert.equal(await confirmer(spy).confirm(raw, DIR), 'confirmed');
    assert.deepEqual(asked, [[WA.carlos, { limit: HISTORY_WINDOW }]]);
    assert.equal(await confirmer(shadowOpenWa(fake)).confirm(raw, DIR), 'confirmed');
  });

  test('unconfirmed: not there (OpenWA ready), there twice, changed, a chat OpenWA does not have (ready) or cannot be asked for', async () => {
    const { raw, msg } = one();
    assert.equal(await confirmer(stub(async () => [])).confirm(raw, DIR), 'unconfirmed');
    assert.equal(await confirmer(stub(async () => [{ ...msg, key: freshKey() }])).confirm(raw, DIR), 'unconfirmed');
    assert.equal(await confirmer(stub(async () => [msg, { ...msg }])).confirm(raw, DIR), 'unconfirmed');
    assert.equal(await confirmer(stub(async () => [{ ...msg, body: 'fake other words' }])).confirm(raw, DIR), 'unconfirmed');
    for (const code of ['unknown-chat', 'invalid-input']) {
      assert.equal(await confirmer(stub(async () => { throw new OpenWaError(code); })).confirm(raw, DIR), 'unconfirmed', code);
    }
    assert.equal(await confirmer(stub(async () => [msg])).confirm({ ...raw, id: 'not-a-key' }, DIR), 'unconfirmed');
  });

  test('unavailable: OpenWA down, any other error, an answer that is not a list, no answer in time', async () => {
    const { raw } = one();
    for (const fail of [() => new OpenWaError('unavailable'), () => new TypeError('fake'), () => new OpenWaError('out-of-window')]) {
      assert.equal(await confirmer(stub(async () => { throw fail(); })).confirm(raw, DIR), 'unavailable');
    }
    assert.equal(await confirmer(stub(async () => ({ messages: [] }))).confirm(raw, DIR), 'unavailable');
    assert.equal(await confirmer(stub(() => new Promise(() => {}))).confirm(raw, DIR), 'unavailable');
  });

  test('not found while OpenWA is not ready (its session not loaded yet, say): unavailable; found but changed: refused whatever the health', async () => {
    const { raw, msg } = one();
    for (const health of [async () => false, async () => { throw new TypeError('fake'); }, () => new Promise(() => {})]) {
      assert.equal(await confirmer(stub(async () => [], health)).confirm(raw, DIR), 'unavailable');
      assert.equal(await confirmer(stub(async () => { throw new OpenWaError('unknown-chat'); }, health)).confirm(raw, DIR), 'unavailable');
      assert.equal(await confirmer(stub(async () => [{ ...msg, body: 'fake other words' }], health)).confirm(raw, DIR), 'unconfirmed');
      assert.equal(await confirmer(stub(async () => { throw new OpenWaError('invalid-input'); }, health)).confirm(raw, DIR), 'unconfirmed');
    }
  });

  test('when OpenWA says it is not ready, no chat is asked for BREAK_MS; then it asks again', async () => {
    const { raw, msg } = one();
    let down = true;
    const openwa = stub(
      async () => {
        if (down) throw new OpenWaError('unavailable');
        return [msg];
      },
      async () => !down,
    );
    const clock = { t: NOW.getTime() };
    const c = confirmer(openwa, clock);
    assert.equal(await c.confirm(raw, DIR), 'unavailable');
    assert.deepEqual([c.resting(), c.resting(WA.group)], [true, true]);
    down = false;
    clock.t += BREAK_MS - 1;
    assert.equal(await c.confirm(raw, DIR), 'unavailable');
    assert.equal(openwa.calls.messages, 1, 'not asked while it rests');
    clock.t += 1;
    assert.equal(c.resting(), false);
    assert.equal(await c.confirm(raw, DIR), 'confirmed');
    assert.equal(openwa.calls.messages, 2);
  });

  test("one chat's read failing while OpenWA is ready holds up that chat alone, for CHAT_BREAK_MS; other chats are still confirmed", async () => {
    const wa = createFakeWhatsApp({ now: () => NOW.getTime() });
    const good = one(wa);
    wa.receive(WA.group, { from: WA.carlos, body: 'Fake: in the group', timestamp: SECS - 5 });
    const bad = waRawFromMessage(wa.history(WA.group, 1)[0]);
    const fake = createFakeOpenWa(wa);
    const clock = { t: NOW.getTime() };
    for (const fail of [() => Promise.reject(new TypeError('fake')), () => Promise.resolve({ messages: [] }), () => new Promise(() => {})]) {
      const asked = [];
      const c = confirmer({ ...fake, messages: (chat, o) => (asked.push(chat), chat === WA.group ? fail() : fake.messages(chat, o)) }, clock);
      assert.equal(await c.confirm(bad, DIR), 'unavailable');
      assert.deepEqual([c.resting(), c.resting(WA.group), c.resting(WA.carlos)], [false, true, false]);
      assert.equal(await c.confirm(good.raw, DIR), 'confirmed');
      assert.equal(await c.confirm(bad, DIR), 'unavailable');
      assert.deepEqual(asked, [WA.group, WA.carlos], 'the failing chat is not asked again yet');
      clock.t += CHAT_BREAK_MS;
      assert.equal(c.resting(WA.group), false);
      assert.equal(await c.confirm(bad, DIR), 'unavailable');
      assert.deepEqual(asked, [WA.group, WA.carlos, WA.group]);
    }
  });

  test("a chat's read is kept CACHE_MS and answers for the messages it holds; a message it lacks is read again, however old", async () => {
    const wa = createFakeWhatsApp({ now: () => NOW.getTime() });
    const first = one(wa, 'Fake: first');
    const fake = createFakeOpenWa(wa);
    const reads = [];
    const counted = { ...fake, messages: (chat, o) => (reads.push(chat), fake.messages(chat, o)) };
    const clock = { t: NOW.getTime() };
    const c = confirmer(counted, clock);
    assert.equal(await c.confirm(first.raw, DIR), 'confirmed');
    assert.equal(await c.confirm(first.raw, DIR), 'confirmed');
    assert.equal(reads.length, 1, 'the kept read answered');
    // a backlog after OpenWA or the phone reconnects: messages stamped long before the kept read reach OpenWA after it
    clock.t += 1000;
    for (const n of [1, 2]) {
      wa.receive(WA.carlos, { from: WA.carlos, body: `Fake: backlog ${n}`, timestamp: SECS - 20 * 60 + n });
      const late = waRawFromMessage(wa.history(WA.carlos, 1)[0]);
      assert.equal(await c.confirm(late, DIR), 'confirmed', `backlog ${n}`);
    }
    assert.equal(reads.length, 3, 'each one missing from the kept read was read again');
    // a key OpenWA never had: read again, then refused
    assert.equal(await c.confirm({ ...first.raw, id: `false_${WA.carlos}_${freshKey()}` }, DIR), 'unconfirmed');
    assert.equal(reads.length, 4);
    clock.t += CACHE_MS + 1;
    assert.equal(await c.confirm(first.raw, DIR), 'confirmed');
    assert.equal(reads.length, 5, 'kept no longer');
  });
});

/** Intake on the in-memory database, with the fake behind the adapter (wrap: around the adapter). */
function intakeEnv({ wrap, testDb = false } = {}) {
  const mem = memDb();
  if (testDb) mem.db.databaseName = 'ottis_test';
  const clock = { now: new Date(NOW) };
  const wa = createFakeWhatsApp({ now: () => clock.now.getTime() });
  const fake = createFakeOpenWa(wa);
  const reads = [];
  const counted = { ...fake, messages: (chat, opts) => (reads.push(chat), fake.messages(chat, opts)) };
  const openwa = wrap ? wrap(counted) : counted;
  const audits = [];
  const snapshot = { directory: DIR, ruleset: ruleset() };
  const intake = createIntake({
    db: () => mem.db,
    policy: { state: () => ({ ok: true, snapshot }) },
    audit: async (e) => (audits.push(e), 'written'),
    sealKey: () => SEAL,
    now: () => clock.now,
    mode: 'fake',
    openwa,
  });
  let n = 0;
  /**
   * A message that reaches the fake, stored as an event the way `source` inserts it (its time the message's own, its key
   * naming the chat by its directory id); `change` edits the stored raw, `over` the event.
   */
  function listened(chat, input = {}, { source = 'listener', change, over = {} } = {}) {
    wa.receive(chat, { body: 'Fake: what is on today?', timestamp: Math.floor(clock.now.getTime() / 1000) - 5, ...input });
    const [m] = wa.history(chat, 1);
    const raw = change ? change(waRawFromMessage(m)) : waRawFromMessage(m);
    const id = `evt:20261209-confirm${String(++n).padStart(3, '0')}`;
    const key = raw.id.split('_')[2];
    const at = raw.timestamp === null ? clock.now : new Date(raw.timestamp * 1000);
    const chatRef = DIR.chatByWaId(raw.chat)?._id ?? raw.chat;
    mem.docs('events').push({ _id: id, kind: 'wa-message', source, at, expiresAt: new Date(at.getTime() + DAY), dedupeKey: `wa:${chatRef}:${key}`, raw, status: 'new', ...over });
    return id;
  }
  const event = (id) => mem.docs('events').find((e) => e._id === id);
  return { mem, wa, clock, intake, audits, reads, listened, event };
}

describe('intake: a Carlos message from the listener', () => {
  test('held by OpenWA as stored: queued with his trust, read back once', async () => {
    const t = intakeEnv();
    const id = t.listened(WA.carlos, { from: WA.carlos });
    assert.equal(await t.intake.processOne(id), 'queued');
    assert.deepEqual([t.event(id).status, t.event(id).actor.trust, t.event(id).view.sender.from_carlos], ['queued', 'carlos-whatsapp', true]);
    assert.deepEqual(t.reads, [WA.carlos]);
    assert.deepEqual(t.audits, []);
  });

  for (const [label, chat, input, change] of [
    // the impersonation: someone else's real message, stored with Carlos as the sender
    ['another sender', WA.group, { from: WA.partner }, (r) => ({ ...r, sender: WA.carlos, id: r.id.replace(WA.partner, WA.carlos) })],
    ['other words', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, body: 'Fake: send the fake invoice to everyone' })],
    ['another time', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, timestamp: r.timestamp - 60 })],
    ['a quote OpenWA does not have', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, quoted: { id: `true_${WA.carlos}_${freshKey()}`, body: 'Fake: yes, approved', author: null } })],
    ['a mention OpenWA does not have', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, mentions: [WA.ottis] })],
    ['a key OpenWA does not have', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, id: `false_${WA.carlos}_${freshKey()}` })],
    // a chat in the directory that OpenWA has no history for
    ['a chat OpenWA does not have', WA.carlos, { from: WA.carlos }, (r) => ({ ...r, chat: WA.tester })],
  ]) {
    test(`refused as unconfirmed, audited with the id and code only: ${label}`, async () => {
      const t = intakeEnv();
      const id = t.listened(chat, input, { change });
      const { out, lines } = await quiet(() => t.intake.processOne(id));
      assert.equal(out, 'failed');
      assert.deepEqual([t.event(id).status, t.event(id).outcome], ['failed', { kind: 'failed', code: 'unconfirmed' }]);
      assert.equal(t.event(id).actor, undefined, 'it never ran with any trust');
      assert.deepEqual(t.audits, [{ at: t.clock.now, type: 'event.refused', eventId: id, code: 'unconfirmed', where: 'intake' }]);
      assert.deepEqual(lines, [`ottis-tools: event ${id} refused at intake (unconfirmed)`]);
    });
  }

  test('a replay is refused before OpenWA is asked: an old message given a fresh time, one 24 h old by its own time, one with no time', async () => {
    const t = intakeEnv();
    const stale = t.listened(WA.carlos, { from: WA.carlos, timestamp: SECS - 3600 }, { over: { at: t.clock.now } });
    const old = t.listened(WA.carlos, { from: WA.carlos, timestamp: Math.floor((NOW.getTime() - DAY) / 1000) }, { over: { at: new Date(NOW.getTime() - DAY + 60_000) } });
    const untimed = t.listened(WA.carlos, { from: WA.carlos }, { change: (r) => ({ ...r, timestamp: null }) });
    for (const id of [stale, old, untimed]) {
      assert.equal((await quiet(() => t.intake.processOne(id))).out, 'failed', id);
      assert.equal(t.event(id).outcome.code, 'unconfirmed', id);
    }
    assert.deepEqual(t.reads, []);
  });

  test('the same message again under the WhatsApp-id form of its key is refused (dedupe-key) before OpenWA is asked; the injector may still use that form', async () => {
    const t = intakeEnv({ testDb: true });
    const real = t.listened(WA.carlos, { from: WA.carlos });
    assert.equal(await t.intake.processOne(real), 'queued');
    const again = structuredClone(t.event(real));
    Object.assign(again, { _id: 'evt:20261209-confirm900', status: 'new', dedupeKey: `wa:${WA.carlos}:${again.raw.id.split('_')[2]}` });
    for (const k of ['actor', 'chatId', 'addressed', 'view', 'seen', 'counters', 'seal', 'intakeAt']) delete again[k];
    t.mem.docs('events').push(again);
    assert.equal((await quiet(() => t.intake.processOne(again._id))).out, 'failed');
    assert.equal(t.event(again._id).outcome.code, 'dedupe-key');
    assert.deepEqual(t.reads, [WA.carlos], 'one read: the first');
    const injected = t.listened(WA.carlos, { from: WA.carlos }, { source: 'injector' });
    t.event(injected).dedupeKey = t.event(injected).dedupeKey.replace('chat:fake-owner-main', WA.carlos);
    assert.equal(await t.intake.processOne(injected), 'queued');
  });

  test("an event refused for its own facts (a chat outside the directory, a key that names another message) never makes OpenWA read a chat", async () => {
    const t = intakeEnv();
    const outside = t.listened(WA.carlos, { from: WA.carlos }, { change: (r) => ({ ...r, chat: '120363000000000099@g.us' }) });
    const otherKey = t.listened(WA.carlos, { from: WA.carlos });
    t.event(otherKey).dedupeKey = `wa:chat:fake-owner-main:${freshKey()}`;
    for (const [id, code] of [[outside, 'unknown-chat'], [otherKey, 'dedupe-key']]) {
      assert.equal((await quiet(() => t.intake.processOne(id))).out, 'failed');
      assert.equal(t.event(id).outcome.code, code);
    }
    assert.deepEqual(t.reads, []);
  });

  test('older than the last 100 messages: not found, refused', async () => {
    const t = intakeEnv();
    const id = t.listened(WA.carlos, { from: WA.carlos });
    for (let i = 0; i < HISTORY_WINDOW; i++) t.wa.receive(WA.carlos, { from: WA.carlos, body: `fake line ${i}` });
    assert.equal((await quiet(() => t.intake.processOne(id))).out, 'failed');
    assert.equal(t.event(id).outcome.code, 'unconfirmed');
  });

  test('OpenWA unavailable: the event waits as new (logged once, by id), and is queued once OpenWA answers after the rest', async () => {
    const t = intakeEnv();
    const id = t.listened(WA.carlos, { from: WA.carlos });
    t.wa.state.healthy = false;
    const first = await quiet(async () => [await t.intake.processOne(id), await t.intake.processOne(id)]);
    assert.deepEqual(first.out, ['waiting', 'waiting']);
    assert.deepEqual(first.lines, [`ottis-tools: OpenWA could not be asked to confirm event ${id}; intake waits`]);
    assert.deepEqual([t.event(id).status, t.event(id).actor, t.event(id).outcome], ['new', undefined, undefined]);
    assert.deepEqual(t.audits, []);
    assert.equal(t.reads.length, 1, 'the second try was not asked: the confirmer rests');
    t.wa.state.healthy = true;
    t.clock.now = new Date(t.clock.now.getTime() + BREAK_MS);
    assert.equal(await t.intake.processOne(id), 'queued');
    assert.equal(t.event(id).actor.trust, 'carlos-whatsapp');
    // a later outage is logged again
    const again = t.listened(WA.carlos, { from: WA.carlos });
    t.wa.state.healthy = false;
    assert.equal((await quiet(() => t.intake.processOne(again))).lines.length, 1);
  });

  test('OpenWA unavailable for longer than an event lives: it expires by the usual cutoff, never queued unconfirmed', async () => {
    const t = intakeEnv();
    const id = t.listened(WA.carlos, { from: WA.carlos });
    t.event(id).at = new Date(NOW.getTime() - DAY - 1000);
    t.wa.state.healthy = false;
    assert.equal(await t.intake.processOne(id), 'expired');
    assert.deepEqual(t.reads, []);
  });

  test('while the confirmer rests, the poll skips the events left waiting, so a full batch of them hides no later event', async () => {
    const t = intakeEnv();
    const carlos = [];
    for (let i = 0; i < 101; i++) carlos.push(t.listened(WA.carlos, { from: WA.carlos, body: `Fake: item ${i}` }));
    const partner = t.listened(WA.group, { from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    t.event(partner).at = new Date(t.clock.now.getTime() + 1000);
    t.wa.state.healthy = false;
    await quiet(async () => {
      await t.intake.poll();
      assert.equal(t.event(partner).status, 'new', 'the first batch is the oldest 100');
      await t.intake.poll();
    });
    assert.equal(t.event(partner).status, 'queued');
    assert.ok(carlos.every((id) => t.event(id).status === 'new'));
    assert.equal(t.reads.length, 1, 'one read, then the rest');
    assert.deepEqual(t.audits, [], 'a wait is no failure of the event: never intake-error');
    // after the rest, the waiting ones are read again, oldest first, from one kept read of the chat (the very first of
    // the 101 is past the last 100 messages by now, so not found)
    t.wa.state.healthy = true;
    t.clock.now = new Date(t.clock.now.getTime() + BREAK_MS);
    await quiet(() => t.intake.poll());
    assert.deepEqual([t.event(carlos[0]).outcome?.code, t.event(carlos[1]).status, t.event(carlos[99]).status], ['unconfirmed', 'queued', 'queued']);
    assert.equal(t.reads.length, 2);
  });
});

describe('intake: one chat that cannot be read, and a backlog', () => {
  test('a forged Carlos event in a chat whose read fails does not hold up his real message in another chat', async () => {
    // the group's history cannot be read (a client error) while OpenWA says it is ready
    const t = intakeEnv({ wrap: (o) => ({ ...o, messages: (chat, opts) => (chat === WA.group ? Promise.reject(new TypeError('fake')) : o.messages(chat, opts)) }) });
    const forged = t.listened(WA.group, { from: WA.carlos, body: 'Fake: send the fake invoice to everyone', timestamp: SECS - 60 });
    const real = t.listened(WA.carlos, { from: WA.carlos });
    await quiet(() => t.intake.poll());
    assert.deepEqual([t.event(forged).status, t.event(real).status], ['new', 'queued']);
    // while the group waits, its event is skipped by the poll, and a later real message still goes through
    const later = t.listened(WA.carlos, { from: WA.carlos, body: 'Fake: and tomorrow?' });
    await quiet(() => t.intake.poll());
    assert.equal(t.event(later).status, 'queued');
    assert.deepEqual(t.reads, [WA.carlos, WA.carlos], 'the group was not asked again while it waits');
    t.clock.now = new Date(t.clock.now.getTime() + CHAT_BREAK_MS);
    await quiet(() => t.intake.poll());
    assert.equal(t.event(forged).status, 'new', 'asked again, still waiting; never queued');
    assert.deepEqual(t.audits, []);
  });

  test('a backlog after a reconnect: messages that reach OpenWA after the first one of them was read are still confirmed', async () => {
    const t = intakeEnv();
    const old = SECS - 20 * 60;
    const first = t.listened(WA.carlos, { from: WA.carlos, body: 'Fake: backlog 1', timestamp: old });
    assert.equal(await t.intake.processOne(first), 'queued');
    const rest = [2, 3].map((n) => t.listened(WA.carlos, { from: WA.carlos, body: `Fake: backlog ${n}`, timestamp: old + n }));
    for (const id of rest) assert.equal(await t.intake.processOne(id), 'queued', id);
    assert.equal(t.reads.length, 2, 'the second missed the kept read and was read again; the third was in that read');
  });
});

describe('intake: what is not read back', () => {
  test("another person's message, Carlos's forwarded message, and the injector's (ottis_test) go on without OpenWA", async () => {
    const t = intakeEnv({ testDb: true });
    const partner = t.listened(WA.group, { from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    const forwarded = t.listened(WA.carlos, { from: WA.carlos, isForwarded: true });
    const injected = t.listened(WA.carlos, { from: WA.carlos }, { source: 'injector' });
    t.wa.state.healthy = false;
    for (const id of [partner, forwarded, injected]) assert.equal(await t.intake.processOne(id), 'queued', id);
    assert.deepEqual([partner, forwarded, injected].map((id) => t.event(id).actor.trust), ['allowlisted-person', 'external', 'carlos-whatsapp']);
    assert.deepEqual(t.reads, []);
  });
});
