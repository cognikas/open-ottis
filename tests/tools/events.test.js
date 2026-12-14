// Events offline: event id and local time; the WhatsApp raw and dedupe key; the actor table; the view's closed schema;
// rule:wake.named's condition; the seal; database failures intake does not count; the no-policy step; /call's
// settle hook. The database parts are in tests/db/events.test.js. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Binary, Decimal128, Long, MongoNetworkError, MongoServerError, MongoServerSelectionError, ObjectId, Timestamp } from 'mongodb';
import { eventActor, auditActor, ottisActor, storedActor } from '../../tools/events/actor.ts';
import { carlosUserId } from '../../tools/events/carlos.ts';
import { localTime, localTimeDay, newEventId, timeZoneOf } from '../../tools/events/model.ts';
import { asWaRaw, messageFromWaRaw, stanzaKey, waDedupeKey, waRawFromMessage } from '../../tools/events/raw.ts';
import { isView, namedMatch } from '../../tools/events/view.ts';
import { isSeen } from '../../tools/events/seen.ts';
import { isTransient } from '../../tools/events/intake.ts';
import { acceptedInsert, deriveSealKey, hasInsertSeal, hasIntakeSeal, insertSeal, intakeSeal, KNOWN_FIELDS, sealedForInsert } from '../../tools/events/seal.ts';
import { createEventHooks } from '../../tools/events/calls.ts';
import { wakeRequest } from '../../rules/index.js';
import { EVENT_ID as EVENT_ID_PATTERN } from '../../tools/audit.ts';
import { call, EVENT_ID, fakeDb, HASH_KEY, startApp, TOOL_USE_ID } from './helpers.js';
import { directory, policyDocs, ruleset, WA, waMsg } from './events-helpers.js';

const NOW = new Date('2026-12-09T15:15:00.000Z'); // 10:15 local

describe('the event id and the local time', () => {
  test("evt:<local date>-<10 random>, migration 0007's pattern; the date is local, not UTC's", () => {
    const id = newEventId(new Date('2026-12-10T03:00:00.000Z'), 'America/Bogota');
    assert.match(id, new RegExp(EVENT_ID_PATTERN));
    assert.match(id, /^evt:20261209-[a-z0-9]{10}$/);
    assert.notEqual(newEventId(NOW, 'America/Bogota'), newEventId(NOW, 'America/Bogota'));
  });

  test("time_local reads like 4.2's example; settings.timezone wins, else UTC", () => {
    assert.equal(localTime(NOW, 'America/Bogota'), '2026-12-09 10:15 Bogota');
    assert.equal(localTime(NOW, 'Etc/UTC'), '2026-12-09 15:15 UTC');
    assert.equal(timeZoneOf(directory()), 'America/Bogota');
  });

  test('localTimeDay adds the English weekday after the date; the weekday is the local one', () => {
    assert.equal(localTimeDay(NOW, 'America/Bogota'), '2026-12-09 Wed 10:15 Bogota');
    assert.equal(localTimeDay(NOW, 'Etc/UTC'), '2026-12-09 Wed 15:15 UTC');
    // 2026-12-14 02:30 UTC is still Sunday the 13th in Bogota, and already Monday in UTC and Tokyo.
    const LATE = new Date('2026-12-14T02:30:00.000Z');
    assert.equal(localTimeDay(LATE, 'America/Bogota'), '2026-12-13 Sun 21:30 Bogota');
    assert.equal(localTimeDay(LATE, 'Etc/UTC'), '2026-12-14 Mon 02:30 UTC');
    assert.equal(localTimeDay(LATE, 'Asia/Tokyo'), '2026-12-14 Mon 11:30 Tokyo');
  });

  test('the zone helpers', () => {
    assert.equal(timeZoneOf(null), 'UTC');
    assert.equal(timeZoneOf({ settings: { timezone: 'Not/AZone' } }), 'UTC');
  });
});

describe('the raw of a WhatsApp event', () => {
  test('from an OpenWA payload: chat, sender, the stanza key, the quote, mentions; isForwarded true for anything truthy', () => {
    const msg = waMsg({ key: '3EB0AAAABBBBCCCC', body: 'Ottis, fake text', quotedMessage: { id: `true_${WA.group}_3EB0DDDDEEEEFFFF_${WA.ottis}`, body: 'fake earlier text', author: WA.ottis }, mentionedJidList: [WA.ottis], isForwarded: 1 });
    const raw = waRawFromMessage(msg);
    assert.deepEqual(raw, {
      id: msg.id,
      chat: WA.group,
      sender: WA.partner,
      fromMe: false,
      type: 'chat',
      body: 'Ottis, fake text',
      timestamp: null,
      quoted: { id: `true_${WA.group}_3EB0DDDDEEEEFFFF_${WA.ottis}`, body: 'fake earlier text', author: WA.ottis },
      mentions: [WA.ottis],
      isForwarded: true,
    });
    assert.ok(asWaRaw(raw));
    assert.equal(stanzaKey(raw.id), '3EB0AAAABBBBCCCC');
    assert.equal(waDedupeKey('chat:fake-group', raw), 'wa:chat:fake-group:3EB0AAAABBBBCCCC');
    // Back to the payload the gate reads: the same wake facts.
    const back = wakeRequest({ msg: messageFromWaRaw(raw), sentKeys: [] }, directory(), NOW.toISOString());
    const direct = wakeRequest({ msg, sentKeys: [] }, directory(), NOW.toISOString());
    assert.deepEqual(back.message, direct.message);
    assert.deepEqual(back.actor, direct.actor);
  });

  test('media data never lands in raw: a media body is dropped, an image keeps its caption', () => {
    assert.equal(waRawFromMessage(waMsg({ type: 'ptt', body: 'ZmFrZSBhdWRpbw==' })).body, '');
    assert.equal(waRawFromMessage(waMsg({ type: 'image', body: 'fake caption' })).body, 'fake caption');
  });

  test('no usable id, chat or sender: no raw; a stored raw must have exactly its shape', () => {
    assert.equal(waRawFromMessage(waMsg({ id: undefined })), null);
    assert.equal(waRawFromMessage(waMsg({ id: 'no-key-here' })), null, 'an id without a stanza key');
    assert.equal(waRawFromMessage({ ...waMsg(), chatId: undefined, from: undefined }), null);
    const raw = waRawFromMessage(waMsg());
    assert.equal(asWaRaw({ ...raw, extra: 1 }), null);
    assert.equal(asWaRaw((({ isForwarded, ...rest }) => rest)(raw)), null, 'isForwarded is required');
    assert.equal(asWaRaw({ ...raw, isForwarded: 'no' }), null);
  });
});

// --- The actor table (4.3) ----------------------------------------------------------------------

const RAW_FOR = (opts) => waRawFromMessage(waMsg(opts));
const waEvent = (opts = {}, over = {}) => ({ _id: 'evt:20261209-fakeevt001', kind: 'wa-message', source: 'injector', at: NOW, dedupeKey: 'wa:x:y', raw: RAW_FOR(opts), status: 'new', ...over });

/** A fake db with users (betterauth_user) and talk lines. */
function talkDb({ users = [], lines = [] } = {}) {
  const f = fakeDb();
  f.docs('betterauth_user').push(...users);
  f.docs('ottistools_talk').push(...lines);
  return f.db;
}
const carlosUser = (over = {}) => ({ _id: new ObjectId(), role: 'superadmin', twoFactorEnabled: true, banned: false, ottisCarlos: true, ...over });
const lineOf = (user, over = {}) => ({ _id: new ObjectId(), at: NOW, userId: user._id.toHexString(), text: 'Fake: what is on today?', ...over });
const talkEvent = (line, over = {}) => ({
  _id: 'evt:20261209-fakeevt002',
  kind: 'carlos-session',
  source: 'tools',
  at: NOW,
  dedupeKey: `talk:${line._id.toHexString()}`,
  raw: { talkId: line._id.toHexString(), userId: line.userId, text: line.text },
  status: 'new',
  ...over,
});

const ctx = (db = talkDb(), over = {}) => ({ db, directory: directory(), now: NOW, testDb: true, ...over });

describe('the actor table (4.3), from raw only', () => {
  test("wa-message: Carlos's number is carlos-whatsapp; forwarded, the same number is external", async () => {
    const plain = await eventActor(waEvent({ chat: WA.carlos, sender: WA.carlos }), ctx());
    assert.equal(plain.ok && plain.actor.trust, 'carlos-whatsapp');
    const fwd = await eventActor(waEvent({ chat: WA.carlos, sender: WA.carlos, isForwarded: true }), ctx());
    assert.equal(fwd.ok && fwd.actor.trust, 'external');
    assert.equal(fwd.actor.id, 'person:fake-owner');
  });

  test('wa-message: an allowlisted person, and a stranger (external)', async () => {
    assert.equal((await eventActor(waEvent({ sender: WA.partner }), ctx())).actor.trust, 'allowlisted-person');
    const s = await eventActor(waEvent({ sender: WA.stranger }), ctx());
    assert.deepEqual([s.actor.trust, s.actor.id], ['external', undefined]);
  });

  test("each kind from its own source only; the injector's only on ottis_test", async () => {
    for (const source of ['tools', 'panel']) assert.deepEqual(await eventActor(waEvent({}, { source }), ctx()), { ok: false, code: 'bad-source' }, source);
    assert.deepEqual(await eventActor(waEvent(), ctx(undefined, { testDb: false })), { ok: false, code: 'bad-source' });
    assert.equal((await eventActor(waEvent({}, { source: 'listener' }), ctx(undefined, { testDb: false }))).ok, true);
    const user = carlosUser();
    const line = lineOf(user);
    for (const source of ['injector', 'listener', 'panel']) {
      assert.deepEqual(await eventActor(talkEvent(line, { source }), ctx(talkDb({ users: [user], lines: [line] }))), { ok: false, code: 'bad-source' }, source);
    }
    for (const kind of ['session-request', 'reminder', 'schedule']) {
      assert.deepEqual(await eventActor({ ...waEvent(), kind, source: 'injector', raw: {} }, ctx()), { ok: false, code: 'bad-source' }, kind);
    }
    assert.deepEqual(await eventActor(waEvent({}, { raw: { body: 'no shape' } }), ctx()), { ok: false, code: 'bad-raw' });
  });

  test('carlos-session: carlos-session only while the line exists, names its author, and that author is the one Carlos user', async () => {
    const user = carlosUser();
    const line = lineOf(user);
    const db = talkDb({ users: [user], lines: [line] });
    const ok = await eventActor(talkEvent(line), ctx(db));
    assert.equal(ok.ok, true);
    assert.deepEqual([ok.actor.trust, ok.actor.id, ok.line.text], ['carlos-session', 'person:fake-owner', line.text]);
    const refused = async (event, d = db) => assert.deepEqual(await eventActor(event, ctx(d)), { ok: false, code: 'not-carlos' });
    // The event's own claims do not count: its dedupe key, raw ids and author must match the line.
    await refused(talkEvent(line, { dedupeKey: 'talk:other' }));
    await refused(talkEvent(line, { raw: { ...talkEvent(line).raw, userId: 'someone-else' } }));
    await refused(talkEvent(lineOf(user)), db); // no such line
    const other = { _id: new ObjectId(), role: 'superadmin', twoFactorEnabled: true, banned: false };
    const otherLine = lineOf(other);
    await refused(talkEvent(otherLine), talkDb({ users: [user, other], lines: [otherLine] }));
  });

  test('the Carlos user: exactly one marked user, a superadmin, two-factor enrolled, not banned (even by a ban that ran out)', async () => {
    const u = carlosUser();
    assert.equal(await carlosUserId(talkDb({ users: [u] }), NOW), u._id.toHexString());
    assert.equal(await carlosUserId(talkDb({ users: [] }), NOW), null, 'none marked');
    assert.equal(await carlosUserId(talkDb({ users: [u, carlosUser()] }), NOW), null, 'two marked: fail closed');
    for (const over of [{ role: 'admin' }, { banned: true }, { banned: true, banExpires: new Date(NOW.getTime() - 1000) }, { twoFactorEnabled: false }, { role: 'owner' }]) {
      assert.equal(await carlosUserId(talkDb({ users: [carlosUser(over)] }), NOW), null, JSON.stringify(over));
    }
    // A line by the owner user stops counting once that user is no longer the owner user.
    const line = lineOf(u);
    assert.deepEqual(await eventActor(talkEvent(line), ctx(talkDb({ users: [{ ...u, banned: true }], lines: [line] }))), { ok: false, code: 'not-carlos' });
  });

  test("session-request: the bound session's name from the directory by id; Ottis's own session is refused", async () => {
    const req = (sessionId) => ({ ...waEvent(), kind: 'session-request', source: 'tools', raw: { sessionId, request: 'fake' } });
    const peer = await eventActor(req('session:fake-builder'), ctx());
    assert.deepEqual([peer.actor.kind, peer.actor.id, peer.actor.trust, peer.actor.channel], ['session', 'session:fake-builder', 'internal-session', 'a2a']);
    assert.equal((await eventActor(req('session:nobody'), ctx())).actor.trust, 'external');
    assert.deepEqual(await eventActor(req('session:ottis'), ctx()), { ok: false, code: 'actor' });
  });

  test("reminder and schedule: Ottis's own session (system); without it in the settings, refused", async () => {
    for (const kind of ['reminder', 'schedule']) {
      const r = await eventActor({ ...waEvent(), kind, source: 'tools', raw: {} }, ctx());
      assert.deepEqual([r.actor.kind, r.actor.id, r.actor.trust, r.actor.channel], ['session', 'session:ottis', 'internal-session', 'system'], kind);
    }
    const noSettings = { ...directory(), settings: null };
    assert.deepEqual(await eventActor({ ...waEvent(), kind: 'reminder', source: 'tools', raw: {} }, ctx(undefined, { directory: noSettings })), { ok: false, code: 'no-ottis-session' });
    assert.equal(ottisActor(directory()).id, 'session:ottis');
  });

  test('stored and audited actors never carry the WhatsApp id', async () => {
    const r = await eventActor(waEvent({ sender: WA.partner }), ctx());
    assert.equal(r.actor.waId, WA.partner, 'resolveActor has it...');
    assert.deepEqual(storedActor(r.actor), { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person', channel: 'whatsapp', excluded: false });
    assert.deepEqual(auditActor(r.actor), { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person' });
    assert.deepEqual(auditActor((await eventActor(waEvent({ sender: WA.stranger }), ctx())).actor), { kind: 'person', id: null, trust: 'external' });
  });
});

describe('the view (4.2) and addressed', () => {
  const example = {
    event_id: 'evt:20261209-abcdefghij',
    kind: 'wa-message',
    time_local: '2026-12-09 Wed 10:15 Bogota',
    chat: { id: 'chat:fake-family', name: 'Fake family', type: 'group' },
    sender: { name: 'Fake partner', in_contacts: true, from_carlos: false },
    addressed: true,
    mentions_carlos: false,
    forwarded: false,
    message: { id: '3EB0AAAA0001', text: 'Fake text, with a number 999 in it.', quoted: null, media: null },
    answers_question: null,
  };

  test("4.2's example passes the closed schema", () => {
    assert.equal(isView(example), true);
    assert.equal(isView({ ...example, chat: { ...PANEL_CHAT } }), true);
  });

  const PANEL_CHAT = { id: 'panel', name: 'Talk page', type: 'panel' };

  test('a WhatsApp id or a number never fits an id or a name; no extra field', () => {
    for (const [label, view] of [
      ['a WhatsApp chat id', { ...example, chat: { ...example.chat, id: WA.group } }],
      ['a serialized message id', { ...example, message: { ...example.message, id: `false_${WA.group}_3EB0AAAA0001_${WA.partner}` } }],
      ['a WhatsApp id as a name', { ...example, sender: { ...example.sender, name: WA.partner } }],
      ['a number as a name', { ...example, sender: { ...example.sender, name: '+00 00000 0001' } }],
      ['a number as a quoted author', { ...example, message: { ...example.message, quoted: { id: '3EB0AAAA0002', text: 'x', from: '0000000001' } } }],
      ['an extra field', { ...example, waId: WA.partner }],
      ['an extra sender field', { ...example, sender: { ...example.sender, phone: '+00 000' } }],
      ['a bad event id', { ...example, event_id: 'evt:1' }],
    ]) {
      assert.equal(isView(view), false, label);
    }
  });

  test("rule:wake.named's condition, through evaluate, on the live ruleset; disabled or missing never matches", () => {
    const rules = ruleset().rules;
    const req = (body) => wakeRequest({ msg: waMsg({ body }), sentKeys: [] }, directory(), NOW.toISOString());
    assert.equal(namedMatch(rules, req('Ottis, fake question')), true);
    assert.equal(namedMatch(rules, req('fakebot, fake question')), true, 'the seeded pattern');
    assert.equal(namedMatch(rules, req('just a fake chat line')), false);
    assert.equal(namedMatch(rules.map((r) => (r._id === 'rule:wake.named' ? { ...r, enabled: false } : r)), req('Ottis, hi')), false);
    assert.equal(namedMatch(rules.filter((r) => r._id !== 'rule:wake.named'), req('Ottis, hi')), false);
  });

  test('seen: an id counts only for its own chat', () => {
    const event = { seen: { messages: [{ id: '3EB0AAAA0001', chatId: 'chat:fake-group' }], chats: [] } };
    assert.equal(isSeen(event, 'chat:fake-group', '3EB0AAAA0001'), true);
    assert.equal(isSeen(event, 'chat:fake-group-two', '3EB0AAAA0001'), false);
    assert.equal(isSeen({}, 'chat:fake-group', '3EB0AAAA0001'), false);
  });

  test('the fixture policy is what the db tests store', () => {
    assert.equal(policyDocs().settings[0].timezone, 'America/Bogota');
  });
});

describe('the seal (lead ruling on the security review)', () => {
  const key = deriveSealKey(HASH_KEY);
  const reminder = { _id: 'evt:20261209-aaaaaaaaaa', kind: 'reminder', source: 'tools', at: NOW, expiresAt: NOW, dedupeKey: 'rem:x:1', raw: { chatId: 'chat:fake-group', addressed: true, text: 'fake' }, status: 'new' };
  const wa = { ...reminder, kind: 'wa-message', source: 'injector', dedupeKey: 'wa:x:1', raw: waRawFromMessage(waMsg()) };

  test('the key comes from the audit key, so another key cannot make or check a seal; no key, no seal', () => {
    assert.equal(key.length, 32);
    assert.notDeepEqual(deriveSealKey(`${HASH_KEY}x`), key);
    for (const bad of ['', 'short', undefined]) assert.throws(() => deriveSealKey(bad), /audit key/);
    const other = deriveSealKey(`other-fake-audit-key-${'o'.repeat(20)}`);
    assert.equal(hasInsertSeal(key, sealedForInsert(other, reminder)), false);
  });

  test("the review's probe: a reminder, session request or schedule an inserter writes is not accepted; any seal on a WhatsApp message is refused", () => {
    for (const kind of ['reminder', 'session-request', 'schedule', 'carlos-session']) {
      assert.equal(acceptedInsert(key, { ...reminder, kind }), false, kind);
      assert.equal(acceptedInsert(key, sealedForInsert(key, { ...reminder, kind })), true, `${kind}, sealed by the tools`);
    }
    assert.equal(acceptedInsert(key, wa), true);
    assert.equal(acceptedInsert(key, { ...wa, source: 'listener' }), true);
    for (const source of ['tools', 'panel']) assert.equal(acceptedInsert(key, { ...wa, source }), false, source);
    for (const seal of [{}, null, 'x', { insert: 'ab'.repeat(32) }, { intake: 'ab'.repeat(32) }]) assert.equal(acceptedInsert(key, { ...wa, seal }), false, JSON.stringify(seal));
  });

  test('a seal covers exactly its fields, read back as written; any change to one breaks it', () => {
    const sealed = sealedForInsert(key, reminder);
    assert.equal(hasInsertSeal(key, sealed), true);
    // As Mongo gives it back: other key order, undefined stored as null.
    const back = { status: 'queued', seal: sealed.seal, raw: { text: 'fake', addressed: true, chatId: 'chat:fake-group' }, dedupeKey: 'rem:x:1', at: new Date(NOW.getTime()), source: 'tools', kind: 'reminder', _id: reminder._id, counters: { reads: 3 } };
    assert.equal(hasInsertSeal(key, back), true, 'status and counters are not sealed');
    for (const [label, change] of [
      ['_id', { _id: 'evt:20261209-bbbbbbbbbb' }],
      ['kind', { kind: 'schedule' }],
      ['source', { source: 'panel' }],
      ['dedupeKey', { dedupeKey: 'rem:x:2' }],
      ['at', { at: new Date(NOW.getTime() + 1) }],
      ['at as a string', { at: NOW.toISOString() }],
      ['raw', { raw: { ...reminder.raw, addressed: false } }],
      ['raw, a field added', { raw: { ...reminder.raw, extra: null } }],
    ]) {
      assert.equal(hasInsertSeal(key, { ...sealed, ...change }), false, label);
    }
    const done = { ...reminder, chatId: 'chat:fake-group', actor: { kind: 'session', id: 'session:ottis', trust: 'internal-session', channel: 'system', excluded: false }, addressed: true, view: { event_id: reminder._id, text: 'x' } };
    const withIntake = { ...done, seal: { insert: insertSeal(key, done), intake: intakeSeal(key, done) } };
    assert.equal(hasIntakeSeal(key, withIntake), true);
    for (const change of [{ chatId: 'chat:fake-owner-main' }, { addressed: false }, { actor: { ...done.actor, trust: 'carlos-session' } }, { view: { ...done.view, text: 'y' } }, { chatId: undefined }]) {
      assert.equal(hasIntakeSeal(key, { ...withIntake, ...change }), false, JSON.stringify(change));
    }
    assert.equal(hasIntakeSeal(key, { ...withIntake, seal: { intake: withIntake.seal.intake.toUpperCase() } }), false);
  });

  test("links is not sealed (lead's ruling): the tools set links.approvalId or links.reminderId later without sealing again", () => {
    const done = { ...reminder, chatId: 'chat:fake-group', actor: { kind: 'session', id: 'session:ottis', trust: 'internal-session', channel: 'system', excluded: false }, addressed: true, view: { event_id: reminder._id, text: 'x' } };
    const withIntake = { ...done, seal: { intake: intakeSeal(key, done) } };
    for (const links of [undefined, null, { questionId: 'q' }, { approvalId: 'approval:fake', reminderId: 'reminder:fake' }]) {
      assert.equal(hasIntakeSeal(key, { ...withIntake, links }), true, JSON.stringify(links));
    }
    // What a handler gets: the sealed fields and the tools' own, which include links.
    assert.deepEqual([...KNOWN_FIELDS], ['_id', 'kind', 'source', 'dedupeKey', 'at', 'raw', 'chatId', 'actor', 'addressed', 'view', 'links', 'seen', 'counters', 'status', 'lease']);
  });

  test('the encoding: a $ key never passes for a Date or an ObjectId, and a class it does not know cannot be sealed', () => {
    const id = new ObjectId('0123456789abcdef01234567');
    const sealedAt = sealedForInsert(key, reminder);
    const sealedId = sealedForInsert(key, { ...reminder, raw: { ...reminder.raw, id } });
    // The tag's own shape, as an inserter could store it, is refused, not equal.
    assert.equal(hasInsertSeal(key, { ...sealedAt, at: { $date: NOW.toISOString() } }), false);
    assert.equal(hasInsertSeal(key, { ...sealedId, raw: { ...reminder.raw, id: { $oid: id.toHexString() } } }), false);
    assert.equal(hasInsertSeal(key, sealedId), true, 'a real ObjectId still seals');
    assert.throws(() => insertSeal(key, { ...reminder, at: { $date: NOW.toISOString() } }), /dollar sign/);
    assert.throws(() => insertSeal(key, { ...reminder, raw: { a: [{ b: { $oid: id.toHexString() } }] } }), /dollar sign/, 'at any depth');
    assert.throws(() => insertSeal(key, { ...reminder, raw: { $where: 'x' } }), /dollar sign/);
    for (const [label, v] of [
      ['Long', Long.fromNumber(1)],
      ['Binary', new Binary(Buffer.from('fake'))],
      ['Decimal128', Decimal128.fromString('1')],
      ['Timestamp', new Timestamp({ t: 1, i: 1 })],
      ['Map', new Map([['a', 1]])],
      ['a class', new (class Fake {})()],
      ['a Buffer', Buffer.from('fake')],
    ]) {
      assert.throws(() => insertSeal(key, { ...reminder, raw: { v } }), /unknown class/, label);
      // Stored by an inserter with a valid-looking seal: refused, never thrown.
      assert.equal(acceptedInsert(key, { ...sealedAt, raw: { ...reminder.raw, v } }), false, label);
    }
    // Objects without a prototype (as some decoders make them) are plain objects.
    assert.equal(insertSeal(key, { ...reminder, raw: Object.assign(Object.create(null), reminder.raw) }), sealedAt.seal.insert);
  });
});

describe("intake's retries: what is not the event's fault", () => {
  test('a database that cannot be reached, or an election, is not counted; anything else is', () => {
    const labeled = new MongoServerError({ errmsg: 'fake', code: 112 });
    labeled.addErrorLabel('TransientTransactionError');
    for (const err of [
      new MongoNetworkError('fake'),
      new MongoServerSelectionError('fake', { error: undefined }),
      new MongoServerError({ errmsg: 'fake', code: 10107 }), // NotWritablePrimary
      new MongoServerError({ errmsg: 'fake', code: 11602 }), // InterruptedDueToReplStateChange
      new MongoServerError({ errmsg: 'fake', code: 189 }), // PrimarySteppedDown
      labeled,
    ]) {
      assert.equal(isTransient(err), true, `${err.name} ${err.code ?? ''}`);
    }
    for (const err of [new MongoServerError({ errmsg: 'fake', code: 121 }), new MongoServerError({ errmsg: 'fake', code: 11000 }), new TypeError('fake'), new Error('fake'), 'fake', null]) {
      assert.equal(isTransient(err), false, String(err?.code ?? err));
    }
  });
});

describe('the event step with no policy ever loaded', () => {
  test('unavailable, before any event is looked up or its lease renewed', async () => {
    let touched = false;
    const hooks = createEventHooks({
      db: () => {
        touched = true;
        return null;
      },
      policy: { state: () => ({ ok: false, snapshot: null, version: null, loadedAt: null }) },
      raise: async () => true,
      audit: async () => 'written',
      sealKey: () => deriveSealKey(HASH_KEY),
    });
    const r = await hooks.check({ eventId: EVENT_ID, toolUseId: TOOL_USE_ID, tool: 'get_history', kind: 'read', caller: { id: 'fake-token', kind: 'loop' }, now: NOW });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'unavailable');
    assert.equal(touched, false);
  });
});

describe("/call's settle hook (the result kept on the claim)", () => {
  const actor = { kind: 'session', id: 'session:ottis', trust: 'internal-session' };
  const envelope = (name, input, over = {}) => ({ event_id: EVENT_ID, tool_use_id: TOOL_USE_ID, name, input, ...over });

  function hooks(checkResult) {
    const settled = [];
    return {
      settled,
      events: {
        check: async () => checkResult,
        settle: async (input, result) => {
          settled.push({ tool: input.tool, kind: input.kind, event: input.event, result });
        },
      },
    };
  }

  test('a known event: the call ends, then its result is settled, once, with the event the handler saw', async () => {
    const h = hooks({ ok: true, event: { id: EVENT_ID, claim: { eventId: EVENT_ID, toolUseId: TOOL_USE_ID } }, actor });
    const handlers = { no_action: async () => ({ result: { is_error: false, content: { status: 'done' } } }) };
    const t = await startApp({ events: h.events, handlers });
    try {
      const r = await call(t, envelope('no_action', { reason: 'Fake.' }));
      assert.deepEqual(r.json, { is_error: false, content: { status: 'done' } });
      assert.deepEqual(h.settled, [{ tool: 'no_action', kind: 'end', event: { id: EVENT_ID, claim: { eventId: EVENT_ID, toolUseId: TOOL_USE_ID } }, result: r.json }]);
      // An invalid input under a known event is settled too (the claim keeps invalid-input).
      const bad = await call(t, envelope('no_action', {}));
      assert.equal(bad.json.content.error, 'invalid-input');
      assert.deepEqual(h.settled.at(-1).result, bad.json);
    } finally {
      await t.close();
    }
  });

  test('never for a replay, a refusal at the event step, or a broken envelope', async () => {
    for (const result of [{ ok: true, replay: { is_error: false, content: { status: 'first' } }, actor }, { ok: false, code: 'no-event' }]) {
      const h = hooks(result);
      const t = await startApp({ events: h.events });
      try {
        await call(t, envelope('no_action', { reason: 'Fake.' }));
        await call(t, { not: 'an envelope' });
        assert.deepEqual(h.settled, []);
      } finally {
        await t.close();
      }
    }
  });

  test('a handler that threw may have acted: its answer says so (not "nothing was done"), and that is what is settled', async () => {
    const h = hooks({ ok: true, event: { id: EVENT_ID }, actor });
    const handlers = { send_message: async () => Promise.reject(new Error('fake failure')) };
    const t = await startApp({ events: h.events, handlers });
    const err = console.error;
    console.error = () => undefined;
    try {
      const r = await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }));
      assert.equal(r.json.content.error, 'unavailable');
      assert.match(r.json.content.message, /may have acted/);
      assert.doesNotMatch(r.json.content.message, /nothing was done/);
      assert.deepEqual(h.settled[0].result, r.json);
    } finally {
      console.error = err;
      await t.close();
    }
  });

  test('a settle that fails is logged; the answer stands', async () => {
    const h = hooks({ ok: true, event: { id: EVENT_ID }, actor });
    h.events.settle = async () => Promise.reject(new Error('fake db down'));
    const handlers = { no_action: async () => ({ result: { is_error: false, content: { status: 'done' } } }) };
    const t = await startApp({ events: h.events, handlers });
    const lines = [];
    const err = console.error;
    console.error = (l) => lines.push(String(l));
    try {
      assert.deepEqual((await call(t, envelope('no_action', { reason: 'Fake.' }))).json, { is_error: false, content: { status: 'done' } });
      assert.ok(lines.some((l) => l.includes('could not be kept')), lines.join(' | '));
    } finally {
      console.error = err;
      await t.close();
    }
  });
});
