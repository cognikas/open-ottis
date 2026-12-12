// The read tools and no_action, the shared id resolver (tools/handlers/ids.ts), the names the model may see, seen's
// ref: chats, and the event view's quotes, names and mentions. Offline: OpenWA fake, the events fixture's directory,
// a stand-in for the two writes. Fake ids only; longer ones are built at run time (the privacy guard scans this file).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDirectory } from '../../rules/index.js';
import { createHandlers } from '../../tools/handlers/index.ts';
import { eventChat, isExcludedChat, isSeenIn, resolveChat, seenChatId } from '../../tools/handlers/ids.ts';
import { newRef } from '../../tools/handlers/read.ts';
import { CHAT_REF } from '../../tools/defs/index.ts';
import { hiddenAuthor, holdsPhone, isExcludedSender, maskMentions, safeName, senderName, stripFormat } from '../../tools/names.ts';
import { ACTIONS, EVENTS, MAX_SEEN } from '../../tools/events/model.ts';
import { waDedupeKey, waRawFromMessage } from '../../tools/events/raw.ts';
import { addSeen, isSeen, MAX_SEEN_CHATS } from '../../tools/events/seen.ts';
import { intakeFacts, isView } from '../../tools/events/view.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { policyDocs, ruleset, WA, waMsg } from './events-helpers.js';

const NOW = Date.parse('2026-12-09T15:00:00.000Z');
const T = Math.floor(NOW / 1000);
const EVENT_ID = 'evt:20261209-aaaaaaaaaa';
const EXCLUDED_DM = 'chat:fake-excluded-dm';
const digits = (waId) => waId.split('@')[0];

// The fixture's directory, plus an excluded person's DM and a person whose name is a number.
function policy() {
  const docs = policyDocs();
  docs.chats.push({ _id: EXCLUDED_DM, name: 'Fake Excluded DM', type: 'dm', waIds: [WA.excluded], monitoring: { mode: 'off' }, createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' });
  docs.persons.push({ _id: 'person:fake-numbered', name: `+00 ${'0'.repeat(3)} ${'0'.repeat(4)}`, waIds: [WA.passallDm], trust: 'external', excluded: false });
  // The excluded person gets a name, so a test can show it never reaches the model.
  docs.persons.find((p) => p.waIds?.includes(WA.excluded)).name = 'Fake Ex Name';
  return { ruleset: ruleset(), directory: buildDirectory(docs) };
}

// --- A stand-in for the event's and the claims' writes ----------------------------------------------

const getPath = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
function setPath(doc, path, value) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = value;
}
const sameValue = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/** The aggregation operators addSeen's update uses, as Mongo evaluates them. */
function evalExpr(e, doc, vars) {
  if (typeof e === 'string') return e.startsWith('$$') ? vars[e.slice(2)] : e.startsWith('$') ? getPath(doc, e.slice(1)) : e;
  if (Array.isArray(e)) return e.map((x) => evalExpr(x, doc, vars));
  if (e === null || typeof e !== 'object' || e instanceof Date) return e;
  const [op] = Object.keys(e);
  const a = e[op];
  switch (op) {
    case '$literal':
      return a;
    case '$ifNull':
      return evalExpr(a[0], doc, vars) ?? evalExpr(a[1], doc, vars);
    case '$concatArrays':
      return a.flatMap((x) => evalExpr(x, doc, vars));
    case '$slice':
      return evalExpr(a[0], doc, vars).slice(0, a[1]);
    case '$filter':
      return evalExpr(a.input, doc, vars).filter((t) => evalExpr(a.cond, doc, { ...vars, this: t }));
    case '$not':
      return !evalExpr(a[0], doc, vars);
    case '$in':
      return evalExpr(a[1], doc, vars).some((x) => sameValue(x, evalExpr(a[0], doc, vars)));
    default:
      throw new Error(`stand-in: ${op} not supported`);
  }
}

function standInDb() {
  const colls = new Map();
  const failing = new Set();
  const writes = [];
  const docs = (name) => (colls.has(name) ? colls.get(name) : colls.set(name, []).get(name));
  const db = {
    collection: (name) => ({
      async findOneAndUpdate(filter, pipeline, opts = {}) {
        writes.push(name);
        if (failing.has(name)) throw Object.assign(new Error('stand-in down'), { name: 'MongoNetworkError' });
        assert.ok(Array.isArray(pipeline), 'addSeen updates with a pipeline');
        const d = docs(name).find((x) => x._id === filter._id);
        if (!d) return null;
        for (const stage of pipeline) {
          const values = Object.entries(stage.$set).map(([k, e]) => [k, evalExpr(e, d, {})]);
          for (const [k, v] of values) setPath(d, k, structuredClone(v));
        }
        assert.equal(opts.returnDocument, 'after');
        return structuredClone({ _id: d._id, seen: d.seen });
      },
      async updateOne(filter, update) {
        if (failing.has(name)) throw Object.assign(new Error('stand-in down'), { name: 'MongoNetworkError' });
        const d = docs(name).find((x) => Object.entries(filter).every(([k, v]) => getPath(x, k) === v));
        if (!d) return { matchedCount: 0, modifiedCount: 0 };
        for (const [k, v] of Object.entries(update.$set)) setPath(d, k, structuredClone(v));
        return { matchedCount: 1, modifiedCount: 1 };
      },
      // get_history asks which of Ottis's messages carry a session's words (none here).
      find: () => ({ toArray: async () => [] }),
    }),
  };
  return { db, docs, failing, writes };
}

// --- Events, calls and the fake WhatsApp --------------------------------------------------------------

const CARLOS = 'carlos-whatsapp';
const PARTNER = 'allowlisted-person';

/** A taken WhatsApp event in chat:fake-group from the partner (or the owner), as a handler gets it. */
function makeEvent({ trust = PARTNER, chatId = 'chat:fake-group', kind = 'wa-message', chat = WA.group, seen = { messages: [], chats: [] }, claim = null } = {}) {
  const sender = trust === CARLOS ? WA.carlos : WA.partner;
  const raw = kind === 'wa-message' ? waRawFromMessage(waMsg({ chat, sender, ts: T })) : {};
  return { id: EVENT_ID, doc: { _id: EVENT_ID, kind, source: kind === 'wa-message' ? 'injector' : 'tools', raw, chatId, seen, status: 'taken' }, actor: { trust }, claim };
}

function setup({ event = makeEvent(), healthy = true } = {}) {
  const wa = createFakeWhatsApp({ now: () => NOW });
  wa.state.healthy = healthy;
  const reads = [];
  const fake = createFakeOpenWa(wa);
  const openwa = { ...fake, messages: (...a) => (reads.push(['messages', ...a]), fake.messages(...a)), chats: (...a) => (reads.push(['chats', ...a]), fake.chats(...a)) };
  const store = standInDb();
  store.docs(EVENTS).push({ _id: event.id, seen: structuredClone(event.doc.seen) });
  const alerts = [];
  const handlers = createHandlers({ db: () => store.db, openwa, raise: async (type) => (alerts.push(type), true) });
  const pol = policy();
  /** One call, with the event's seen as the call would read it now (each call reads the event again). */
  const call = (tool, input, ev = event) => {
    const stored = store.docs(EVENTS).find((d) => d._id === ev.id);
    const fresh = { ...ev, doc: { ...ev.doc, seen: structuredClone(stored?.seen ?? ev.doc.seen) } };
    return handlers[tool]({ tool, input, event: fresh, actor: null, caller: { id: 'tok', kind: 'loop' }, eventId: ev.id, toolUseId: 'toolu_fake01', now: new Date(NOW), policy: pol, policyOk: true });
  };
  const storedSeen = () => store.docs(EVENTS).find((d) => d._id === event.id).seen;
  return { wa, reads, store, handlers, call, event, alerts, storedSeen, dir: pol.directory };
}

const json = (r) => JSON.stringify(r);
/** The result's token bound, as read.ts counts it: ASCII at 3 a token, any other code point a token. */
const tokens = (s) => Array.from(s).reduce((t, ch) => t + (ch.codePointAt(0) < 0x80 ? 1 / 3 : 1), 0);
/** Nothing the model gets holds a WhatsApp id or a long run of digits. */
function assertNoIds(result) {
  const s = json(result);
  assert.doesNotMatch(s, /@(c\.us|lid|g\.us)/);
  for (const w of Object.values(WA)) assert.ok(!s.includes(digits(w)), `no ${w.slice(0, 4)}… in the result`);
}

// --- ids.ts -----------------------------------------------------------------------------------------

describe('ids: chat inputs resolve under the event, or are unknown-chat', () => {
  const dir = policy().directory;

  test('a chat: id must exist in the live directory; its WhatsApp chat is the event message\'s for the event\'s own chat', () => {
    const event = makeEvent();
    const own = resolveChat('chat:fake-group', event, dir);
    assert.equal(own.ok, true);
    assert.deepEqual([own.target.waId, own.target.chat._id, own.target.ref], [WA.group, 'chat:fake-group', null]);
    assert.deepEqual(eventChat(event, dir), own.target);
    const other = resolveChat('chat:fake-tester', event, dir);
    assert.deepEqual([other.target.waId, other.target.chat._id], [WA.tester, 'chat:fake-tester']);
    for (const bad of ['chat:fake-nobody', 'chat:Fake', 'ref:aaaaaaaaaaaa', 'panel', '', null, 42]) {
      const r = resolveChat(bad, event, dir);
      assert.equal(r.ok, false, String(bad));
      assert.equal(r.result.content.error, 'unknown-chat');
      assert.ok(!json(r.result).includes('fake-group'), 'the refusal names nothing');
    }
  });

  test('a ref: must be one list_chats stored under this event; malformed seen items never resolve', () => {
    const ref = newRef();
    assert.match(ref, new RegExp(CHAT_REF));
    const event = makeEvent({ seen: { messages: [], chats: [{ ref, waId: WA.unlisted.replace('2@', '5@') }, { ref: 'ref:bbbbbbbbbbbb', waId: 'nope' }, 'ref:cccccccccccc', null, { ref: 'ref:dddddddddddd', waId: WA.group }] } });
    const r = resolveChat(ref, event, dir);
    assert.deepEqual(r.target, { waId: WA.unlisted.replace('2@', '5@'), chat: null, ref });
    assert.equal(seenChatId(r.target), ref);
    for (const bad of ['ref:bbbbbbbbbbbb', 'ref:cccccccccccc', newRef()]) assert.equal(resolveChat(bad, event, dir).ok, false, bad);
    // A chat added to the directory since the ref was given is that chat now (its rules apply).
    const later = resolveChat('ref:dddddddddddd', event, dir);
    assert.deepEqual([later.target.chat._id, later.target.ref, seenChatId(later.target)], ['chat:fake-group', 'ref:dddddddddddd', 'chat:fake-group']);
  });

  test('no own chat for the panel or a schedule; seen is checked per chat', () => {
    assert.equal(eventChat(makeEvent({ kind: 'carlos-session', chatId: null, trust: 'carlos-session' }), dir), null);
    assert.equal(eventChat(makeEvent({ kind: 'schedule', chatId: null }), dir), null);
    const key = 'ABCDEF0123456789';
    const event = makeEvent({ seen: { messages: [{ id: key, chatId: 'chat:fake-group' }], chats: [] } });
    const group = resolveChat('chat:fake-group', event, dir).target;
    const tester = resolveChat('chat:fake-tester', event, dir).target;
    assert.equal(isSeenIn(event, group, key), true);
    assert.equal(isSeenIn(event, tester, key), false);
    assert.equal(isSeenIn(event, group, 'ABCDEF0123456780'), false);
  });

  test('excluded people: a sender by WhatsApp id; a chat by its person or any of its ids', () => {
    assert.equal(isExcludedSender(dir, WA.excluded), true);
    assert.equal(isExcludedSender(dir, WA.partner), false);
    assert.equal(isExcludedSender(dir, null), false);
    assert.equal(isExcludedChat(dir, { waId: WA.excluded, chat: dir.chat(EXCLUDED_DM), ref: null }), true);
    assert.equal(isExcludedChat(dir, { waId: WA.excluded, chat: null, ref: 'ref:aaaaaaaaaaaa' }), true);
    assert.equal(isExcludedChat(dir, { waId: WA.group, chat: dir.chat('chat:fake-group'), ref: null }), false);
  });
});

describe('ids: names the model may see', () => {
  const dir = policy().directory;

  test('a phone number, or a name that holds one, or an id, is never a name; other names may hold an "@"', () => {
    const n = (...parts) => parts.join('');
    const others = [
      n('000', '\u2022', '000', '\u2022', '0'), // bullets
      n('000|', '000|', '0'),
      n('000:', '000:', '0'),
      '\uff10\uff10\uff10\uff10\uff10', // five full-width digits in a row
      '\u2070\u00b9\u00b2 \u00b3\u2074 \u2075\u2076', // seven superscript digits
      n('five0one ', '000 ', '000'),
    ];
    for (const bad of [n('+00 ', '000 ', '000 ', '0000'), n('(000) ', '000-', '0000'), n('000.', '000.', '0000'), n('Ana ', '00000'), n('Work ', '00-00-00-00'), n('000,', '000,', '000'), n('000', '\u2013', '000', '\u2013', '0000'), ...others, 'x@lid', 'someone@c.us', 'a@b', '', '   ', 42, null]) {
      assert.equal(safeName(bad), null, String(bad));
    }
    assert.equal(safeName('Ana @ Office'), 'Ana @ Office');
    assert.equal(safeName('Team 2026 B6'), 'Team 2026 B6');
    assert.equal(holdsPhone('Fake Group 2026'), false);
    assert.equal(safeName('  Fake   Group\u202e 2026 '), 'Fake Group 2026');
    assert.equal(safeName('\u200f\u200e'), null);
    assert.equal(Array.from(safeName('ñ'.repeat(200))).length, 80);
  });

  test('senders: Ottis, Carlos, a directory name, else Unknown sender; never a number', () => {
    assert.equal(senderName(dir, WA.partner, true), 'Ottis');
    assert.equal(senderName(dir, WA.ottis, false), 'Ottis');
    assert.equal(senderName(dir, WA.carlos, false), 'Carlos');
    assert.equal(senderName(dir, WA.partner, false), 'Fake Partner');
    assert.equal(senderName(dir, WA.stranger, false), 'Unknown sender');
    assert.equal(senderName(dir, WA.passallDm, false), 'Unknown sender', 'a name that is a number');
    assert.equal(senderName(dir, null, null), 'Unknown sender');
    assert.equal(senderName(dir, WA.excluded, false), 'Unknown sender', 'an excluded person is never named');
  });

  test('mentions: a name, @someone for an unknown or an excluded person; hidden authors; format characters', () => {
    assert.equal(maskMentions(dir, `hi @${digits(WA.partner)} and @${digits(WA.excluded)} and @${digits(WA.stranger)}`), 'hi @Fake Partner and @someone and @someone');
    assert.equal(hiddenAuthor(dir, WA.excluded, false), true);
    assert.equal(hiddenAuthor(dir, null, false), true, 'no readable author: it may be an excluded person');
    assert.equal(hiddenAuthor(dir, null, null), true);
    assert.equal(hiddenAuthor(dir, null, true), false);
    assert.equal(hiddenAuthor(dir, WA.ottis, null), false);
    assert.equal(hiddenAuthor(dir, WA.stranger, false), false, 'not in the directory is not hidden');
    // Bidi, zero-width and tag characters go; the joiner and variation selectors stay (emoji keep their shape).
    assert.equal(stripFormat('a\u202eb\u200bc\u{E0041}d\u2066e\u200d\u2764\ufe0f'), 'abcde\u200d\u2764\ufe0f');
  });
});

// --- get_history --------------------------------------------------------------------------------------

describe('get_history: the read guard', () => {
  test("someone else's event reads only its own chat; nothing is asked of OpenWA otherwise, and nothing says whether a chat exists", async () => {
    const s = setup();
    for (const chat_id of ['chat:fake-tester', 'chat:fake-nobody', 'chat:fake-owner-main', 'ref:aaaaaaaaaaaa']) {
      const r = await s.call('get_history', { chat_id });
      assert.equal(r.result.content.error, 'not-allowed', chat_id);
      assert.match(r.result.content.message, /only the event's own chat/);
      assert.equal(r.audit.targetChatId, chat_id);
    }
    assert.deepEqual(s.reads, []);
  });

  test('a reminder reads its own chat; a schedule has none to read', async () => {
    const rem = setup({ event: makeEvent({ kind: 'reminder', trust: 'internal-session' }) });
    rem.wa.receive(WA.group, { from: WA.partner, body: 'hi', timestamp: T });
    assert.equal((await rem.call('get_history', { chat_id: 'chat:fake-group' })).result.is_error, false);
    const sched = setup({ event: makeEvent({ kind: 'schedule', chatId: null, trust: 'internal-session' }) });
    assert.equal((await sched.call('get_history', { chat_id: 'chat:fake-group' })).result.content.error, 'not-allowed');
  });

  test("Carlos's events read any chat in the directory; an excluded person's chat is never read", async () => {
    const s = setup({ event: makeEvent({ trust: CARLOS, chatId: 'chat:fake-owner-main', chat: WA.carlos }) });
    s.wa.addChat(WA.tester, 'Fake Tester');
    s.wa.receive(WA.tester, { body: 'see you tomorrow', timestamp: T - 60 });
    s.wa.addChat(WA.excluded, 'x');
    s.wa.receive(WA.excluded, { body: 'private', timestamp: T });
    const r = await s.call('get_history', { chat_id: 'chat:fake-tester' });
    assert.equal(r.result.is_error, false);
    assert.deepEqual(r.result.content.messages.map((m) => [m.from, m.text]), [['Fake Tester', 'see you tomorrow']]);
    const ex = await s.call('get_history', { chat_id: EXCLUDED_DM });
    assert.equal(ex.result.content.error, 'not-allowed');
    assert.match(ex.result.content.message, /excluded-person/);
    assert.equal(s.reads.length, 1, 'the excluded chat was not read');
    assert.equal((await s.call('get_history', { chat_id: 'chat:fake-nobody' })).result.content.error, 'unknown-chat');
  });

  test("an excluded person's chat reached through a ref: is refused too", async () => {
    const seen = { messages: [], chats: [{ ref: 'ref:eeeeeeeeeeee', waId: WA.excluded }] };
    const s = setup({ event: makeEvent({ trust: CARLOS, chatId: 'chat:fake-owner-main', chat: WA.carlos, seen }) });
    s.wa.receive(WA.excluded, { body: 'private', timestamp: T });
    const r = await s.call('get_history', { chat_id: 'ref:eeeeeeeeeeee' });
    assert.equal(r.result.content.error, 'not-allowed');
    assert.match(r.result.content.message, /excluded-person/);
    assert.deepEqual(s.reads, []);
  });
});

describe('get_history: what the model sees', () => {
  test('oldest first: sender name, local time, text and quoted text; no ids unless asked; nothing that is a WhatsApp id', async () => {
    const s = setup();
    s.wa.addChat(WA.group, 'Fake Group');
    const first = s.wa.receive(WA.group, { from: WA.tester, body: 'Is the fake invoice ready?', timestamp: T - 120 });
    s.wa.receive(WA.group, { fromMe: true, body: 'I will check.', quoteKey: first, timestamp: T - 60 });
    s.wa.receive(WA.group, { from: WA.carlos, body: `@${digits(WA.partner)} please send it`, mentions: [WA.partner], timestamp: T - 30 });
    s.wa.receive(WA.group, { from: WA.stranger, body: 'me too', timestamp: T });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group' });
    assert.equal(r.result.is_error, false);
    assert.deepEqual(r.result.content, {
      messages: [
        { from: 'Fake Tester', time: '2026-12-09 09:58 Bogota', text: 'Is the fake invoice ready?' },
        { from: 'Ottis', time: '2026-12-09 09:59 Bogota', text: 'I will check.', quoted: { from: 'Fake Tester', text: 'Is the fake invoice ready?' } },
        { from: 'Carlos', time: '2026-12-09 09:59 Bogota', text: '@Fake Partner please send it' },
        { from: 'Unknown sender', time: '2026-12-09 10:00 Bogota', text: 'me too' },
      ],
    });
    assertNoIds(r.result);
    assert.deepEqual(s.storedSeen(), { messages: [], chats: [] }, 'nothing goes into seen without include_ids');
    assert.deepEqual(s.reads, [['messages', WA.group, { limit: 20 }]]);
  });

  test("excluded people's messages are dropped and a quote of one is [hidden]; so is a group message with no known author", async () => {
    const s = setup();
    const secret = s.wa.receive(WA.group, { from: WA.excluded, body: 'excluded words', timestamp: T - 90 });
    s.wa.receive(WA.group, { from: WA.partner, body: 'replying', quoteKey: secret, timestamp: T - 60 });
    const ok = s.wa.receive(WA.group, { from: WA.tester, body: 'visible', timestamp: T - 50 });
    s.wa.receive(WA.group, { from: WA.partner, body: 'agreed', quoteKey: ok, timestamp: T - 40 });
    s.wa.receive(WA.group, { body: 'no author', timestamp: T - 30 });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', include_ids: true });
    const m = r.result.content.messages;
    assert.deepEqual(m.map((x) => [x.from, x.text, x.quoted ?? null]), [
      ['Fake Partner', 'replying', { text: '[hidden]' }],
      ['Fake Tester', 'visible', null],
      ['Fake Partner', 'agreed', { from: 'Fake Tester', text: 'visible' }],
    ]);
    assert.ok(!json(r.result).includes('excluded words'));
    assert.ok(!json(r.result).includes(secret), "the excluded message's id is never shown");
    assert.ok(!s.storedSeen().messages.some((x) => x.id === secret));
  });

  test('media is a label, never its content; an image keeps its caption after the label', async () => {
    const s = setup();
    const bytes = new Uint8Array([1, 2, 3]);
    s.wa.receive(WA.group, { from: WA.partner, media: { bytes, mime: 'image/jpeg' }, body: 'the receipt', timestamp: T - 30 });
    s.wa.receive(WA.group, { from: WA.partner, media: { bytes, mime: 'application/pdf', filename: 'fake-contract.pdf' }, timestamp: T - 20 });
    s.wa.receive(WA.group, { from: WA.partner, type: 'ptt', media: { bytes, mime: 'audio/ogg' }, timestamp: T - 10 });
    s.wa.receive(WA.group, { from: WA.partner, type: 'vcard', body: 'BEGIN:VCARD fake', timestamp: T });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group' });
    assert.deepEqual(r.result.content.messages.map((m) => m.text), ['[image] the receipt', '[document]', '[voice note]', '[contact card]']);
    assert.ok(!json(r.result).includes('fake-contract'));
  });

  test('each text is cut at 1,000 characters; the result at about 6,000 tokens, keeping the newest', async () => {
    const s = setup();
    s.wa.receive(WA.group, { from: WA.partner, body: 'ñ'.repeat(1500), timestamp: T - 100 });
    const one = await s.call('get_history', { chat_id: 'chat:fake-group' });
    assert.equal(one.result.content.messages[0].text, `${'ñ'.repeat(1000)}[…cut]`);
    for (let i = 0; i < 49; i++) s.wa.receive(WA.group, { from: WA.partner, body: `${i} ${'x'.repeat(1200)}`, timestamp: T - 99 + i });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', limit: 50, include_ids: true });
    const m = r.result.content.messages;
    assert.ok(m.length > 5 && m.length < 50, `${m.length} lines`);
    assert.ok(tokens(json(r.result.content)) <= 6000 + 50, 'about 6,000 tokens');
    assert.match(m.at(-1).text, /^48 x/, 'the newest is kept');
    assert.match(r.result.content.note, /Older messages were left out/);
    assert.equal(s.storedSeen().messages.length, m.length, 'only the ids shown go into seen');
  });

  test('text that is not ASCII counts a token a code point, so CJK and emoji keep the bound', async () => {
    const s = setup();
    for (let i = 0; i < 50; i++) s.wa.receive(WA.group, { from: WA.partner, body: `${'\u6f22'.repeat(990)}\u{1F600}`, timestamp: T - 60 + i });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', limit: 50 });
    const m = r.result.content.messages;
    assert.ok(m.length >= 1 && m.length <= 6, `${m.length} lines`);
    assert.ok(tokens(json(r.result.content)) <= 6000 + 50);
    assert.ok(m.every((l) => !/\p{Cs}/u.test(l.text)), 'no pair is split');
  });

  test('history text loses its format characters; an excluded author quoted from outside the batch is still [hidden]', async () => {
    const s = setup();
    const secret = s.wa.receive(WA.group, { from: WA.excluded, body: 'excluded words', timestamp: T - 300 });
    for (let i = 0; i < 25; i++) s.wa.receive(WA.group, { from: WA.partner, body: `filler ${i}`, timestamp: T - 200 + i });
    s.wa.receive(WA.group, { from: WA.partner, body: 'about \u202ethat\u202c, \u{1F469}\u200d\u{1F4BB}', quoteKey: secret, timestamp: T });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', limit: 3 });
    const last = r.result.content.messages.at(-1);
    assert.deepEqual(last, { from: 'Fake Partner', time: '2026-12-09 10:00 Bogota', text: 'about that, \u{1F469}\u200d\u{1F4BB}', quoted: { text: '[hidden]' } });
    assert.ok(!json(r.result).includes('excluded words') && !json(r.result).includes('Fake Ex Name'));
  });

  test('residual (exact ids): an excluded person listed under one WhatsApp id form is not matched under the other', async () => {
    // Exclusion matches the directory's WhatsApp ids exactly: the same number as @c.us is an unknown sender, not excluded.
    const s = setup();
    const otherForm = `${digits(WA.excluded)}@c.us`;
    assert.equal(isExcludedSender(s.dir, otherForm), false);
    s.wa.receive(WA.group, { from: otherForm, body: 'same number, other form', timestamp: T });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group' });
    assert.deepEqual(r.result.content.messages.map((m) => [m.from, m.text]), [['Unknown sender', 'same number, other form']]);
  });

  test('include_ids: the ids shown are exactly those addSeen stored, for this chat', async () => {
    const pre = Array.from({ length: MAX_SEEN - 1 }, (_, i) => ({ id: `ABCD${i.toString(16).toUpperCase().padStart(12, '0')}`, chatId: 'chat:fake-group-two' }));
    const s = setup({ event: makeEvent({ seen: { messages: pre, chats: [] } }) });
    const a = s.wa.receive(WA.group, { from: WA.partner, body: 'one', timestamp: T - 2 });
    const b = s.wa.receive(WA.group, { from: WA.partner, body: 'two', timestamp: T - 1 });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', include_ids: true });
    assert.deepEqual(r.result.content.messages.map((m) => [m.id ?? null, m.text]), [
      [a, 'one'],
      [null, 'two'],
    ]);
    assert.deepEqual(s.storedSeen().messages.at(-1), { id: a, chatId: 'chat:fake-group' });
    assert.ok(!s.storedSeen().messages.some((x) => x.id === b), 'the 200 are full: b was not stored, so it is not shown');
  });

  test('before_id must be seen for that chat; then the older messages are read', async () => {
    const s = setup();
    const keys = [1, 2, 3, 4].map((i) => s.wa.receive(WA.group, { from: WA.partner, body: `m${i}`, timestamp: T - 10 + i }));
    const unseen = await s.call('get_history', { chat_id: 'chat:fake-group', before_id: keys[2] });
    assert.equal(unseen.result.content.error, 'unknown-message');
    assert.deepEqual(s.reads, [], 'nothing was read');
    const first = await s.call('get_history', { chat_id: 'chat:fake-group', limit: 2, include_ids: true });
    assert.deepEqual(first.result.content.messages.map((m) => m.id), keys.slice(2));
    const older = await s.call('get_history', { chat_id: 'chat:fake-group', before_id: keys[2] });
    assert.deepEqual(older.result.content.messages.map((m) => m.text), ['m1', 'm2']);
    // Seen in another chat is not seen here.
    const other = setup({ event: makeEvent({ seen: { messages: [{ id: keys[3], chatId: 'chat:fake-group-two' }], chats: [] } }) });
    assert.equal((await other.call('get_history', { chat_id: 'chat:fake-group', before_id: keys[3] })).result.content.error, 'unknown-message');
  });

  test('adapter errors: out of the window is unknown-message (100 messages back), an unknown chat stays so, anything else is unavailable', async () => {
    const s = setup();
    const oldest = s.wa.receive(WA.group, { from: WA.partner, body: 'old', timestamp: T - 500 });
    for (let i = 0; i < 105; i++) s.wa.receive(WA.group, { from: WA.partner, body: `n${i}`, timestamp: T - 400 + i });
    s.store.docs(EVENTS)[0].seen.messages.push({ id: oldest, chatId: 'chat:fake-group' });
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', before_id: oldest });
    assert.equal(r.result.content.error, 'unknown-message');
    assert.match(r.result.content.message, /100 messages/);
    // chat:fake-tester is in the directory, but the fake WhatsApp does not have it.
    const c = setup({ event: makeEvent({ trust: CARLOS, chatId: 'chat:fake-owner-main', chat: WA.carlos }) });
    assert.equal((await c.call('get_history', { chat_id: 'chat:fake-tester' })).result.content.error, 'unknown-chat');
    const down = setup({ healthy: false });
    const d = await down.call('get_history', { chat_id: 'chat:fake-group' });
    assert.deepEqual([d.result.content.error, d.result.content.message], ['unavailable', 'WhatsApp could not be read now; nothing was read.']);
  });

  test('ids that cannot be kept: nothing is shown', async () => {
    const s = setup();
    s.wa.receive(WA.group, { from: WA.partner, body: 'one', timestamp: T });
    s.store.failing.add(EVENTS);
    const r = await s.call('get_history', { chat_id: 'chat:fake-group', include_ids: true });
    assert.equal(r.result.content.error, 'unavailable');
    assert.ok(!json(r.result).includes('one'));
  });
});

// --- list_chats -------------------------------------------------------------------------------------

describe('list_chats', () => {
  const carlosEvent = () => makeEvent({ trust: CARLOS, chatId: 'chat:fake-owner-main', chat: WA.carlos });
  const other = (n) => WA.unlisted.replace('2@', `${n}@`);

  function filled() {
    const s = setup({ event: carlosEvent() });
    s.wa.addChat(WA.group, 'Fake Group (WhatsApp name)');
    s.wa.receive(WA.group, { from: WA.partner, body: 'group text', timestamp: T - 50 });
    s.wa.addChat(WA.excluded, 'Excluded person');
    s.wa.receive(WA.excluded, { body: 'excluded text', timestamp: T - 10 });
    s.wa.addChat(WA.stranger, `+00 ${'0'.repeat(3)} ${'0'.repeat(3)} ${'0'.repeat(4)}`);
    s.wa.receive(WA.stranger, { body: 'stranger text', timestamp: T - 20 });
    s.wa.addChat(other(5), 'Fake Outside Group');
    s.wa.receive(other(5), { from: WA.stranger, body: 'outside text', timestamp: T - 30 });
    s.wa.addChat(WA.tester, '');
    s.wa.receive(WA.tester, { body: 'tester text', timestamp: T - 40 });
    return s;
  }

  test("only under Carlos's events", async () => {
    const s = setup();
    const r = await s.call('list_chats', {});
    assert.equal(r.result.content.error, 'not-allowed');
    assert.deepEqual(s.reads, []);
  });

  test("by last activity: id, name, type, last time; never content; excluded people's DMs left out; refs for chats outside the directory", async () => {
    const s = filled();
    const r = await s.call('list_chats', {});
    assert.equal(r.result.is_error, false);
    const chats = r.result.content.chats;
    assert.deepEqual(
      chats.map((c) => [c.id.startsWith('ref:') ? 'ref' : c.id, c.name, c.type, c.last]),
      [
        ['ref', 'Unknown chat', 'dm', '2026-12-09 09:59 Bogota'],
        ['ref', 'Fake Outside Group', 'group', '2026-12-09 09:59 Bogota'],
        ['chat:fake-tester', 'Fake Tester DM', 'dm', '2026-12-09 09:59 Bogota'],
        ['chat:fake-group', 'Fake Group', 'group', '2026-12-09 09:59 Bogota'],
      ],
    );
    assert.deepEqual(Object.keys(chats[0]), ['id', 'name', 'type', 'last']);
    assert.doesNotMatch(json(r.result), /text|Excluded/);
    assertNoIds(r.result);
    const refs = chats.filter((c) => c.id.startsWith('ref:')).map((c) => c.id);
    assert.deepEqual(s.storedSeen().chats, [
      { ref: refs[0], waId: WA.stranger },
      { ref: refs[1], waId: other(5) },
    ]);
    for (const ref of refs) assert.match(ref, new RegExp(CHAT_REF));
  });

  test('a chat listed again keeps its ref; a ref then reads through get_history, ids and before_id included; the limit holds', async () => {
    const s = filled();
    const first = (await s.call('list_chats', {})).result.content.chats;
    const writes = s.store.writes.length;
    const again = (await s.call('list_chats', {})).result.content.chats;
    assert.deepEqual(again, first);
    assert.equal(s.storedSeen().chats.length, 2);
    assert.equal(s.store.writes.length, writes, 'no new ref, no write');
    const ref = first.find((c) => c.name === 'Fake Outside Group').id;
    const newer = s.wa.receive(other(5), { from: WA.stranger, body: 'outside newer', timestamp: T - 5 });
    const h = await s.call('get_history', { chat_id: ref, include_ids: true });
    const lines = h.result.content.messages;
    assert.deepEqual(lines.map((m) => [m.from, m.text]), [['Unknown sender', 'outside text'], ['Unknown sender', 'outside newer']]);
    // A ref chat's ids are kept under the ref, for this event only.
    assert.deepEqual(s.storedSeen().messages, lines.map((m) => ({ id: m.id, chatId: ref })));
    assert.equal(lines[1].id, newer);
    const older = await s.call('get_history', { chat_id: ref, before_id: newer });
    assert.deepEqual(older.result.content.messages.map((m) => m.text), ['outside text']);
    // The same key is not seen under another chat's ref.
    const otherRef = first.find((c) => c.name === 'Unknown chat').id;
    assert.equal((await s.call('get_history', { chat_id: otherRef, before_id: newer })).result.content.error, 'unknown-message');
    const two = (await s.call('list_chats', { limit: 2 })).result.content.chats;
    assert.equal(two.length, 2);
    assert.deepEqual(s.reads.at(-1), ['chats', { limit: 22 }]);
  });

  test('refs that cannot be kept are not shown; OpenWA down is unavailable', async () => {
    const s = filled();
    s.store.failing.add(EVENTS);
    assert.equal((await s.call('list_chats', {})).result.content.error, 'unavailable');
    s.store.failing.clear();
    s.wa.state.healthy = false;
    assert.equal((await s.call('list_chats', {})).result.content.error, 'unavailable');
  });
});

// --- seen with ref: chats, and mentions in the event's view -------------------------------------------

describe('seen keeps ids of ref: chats; the event view never shows a mention\'s number', () => {
  test('addSeen stores a message of a ref: chat (5.1\'s handle shape only), and isSeen finds it for that ref alone', async () => {
    const store = standInDb();
    store.docs(EVENTS).push({ _id: EVENT_ID, seen: { messages: [], chats: [] } });
    const key = 'ABCDEF0123456789';
    const r = await addSeen(store.db, EVENT_ID, {
      messages: [
        { id: key, chatId: 'ref:abcdefghij12' },
        { id: key, chatId: 'ref:short' },
        { id: key, chatId: 'ref:ABCDEFGHIJ12' },
        { id: key, chatId: 'ref:abcdefghij123' },
        { id: key, chatId: 'session:fake' },
      ],
    });
    assert.deepEqual(r.messages, [{ id: key, chatId: 'ref:abcdefghij12' }]);
    const doc = store.docs(EVENTS)[0];
    assert.deepEqual(doc.seen.messages, [{ id: key, chatId: 'ref:abcdefghij12' }]);
    assert.equal(isSeen(doc, 'ref:abcdefghij12', key), true);
    assert.equal(isSeen(doc, 'ref:abcdefghij13', key), false);
    assert.equal(isSeen(doc, 'chat:fake-group', key), false);
  });

  test('seen.chats keeps at most 100; a handle not kept is not returned', async () => {
    const store = standInDb();
    const pre = Array.from({ length: MAX_SEEN_CHATS - 1 }, (_, i) => ({ ref: `ref:${i.toString(36).padStart(12, 'a')}`, waId: WA.group }));
    store.docs(EVENTS).push({ _id: EVENT_ID, seen: { messages: [], chats: pre } });
    const add = ['x', 'y', 'z'].map((c) => ({ ref: `ref:${c.repeat(12)}`, waId: WA.group }));
    const r = await addSeen(store.db, EVENT_ID, { chats: add });
    assert.deepEqual(r.chats, [add[0]]);
    assert.equal(store.docs(EVENTS)[0].seen.chats.length, MAX_SEEN_CHATS);
  });

  /** The view intake computes for a message in chat:fake-group (no prior sends, no follow-ups). */
  async function viewOf({ sender = WA.tester, body = 'Ottis, see above', quotedMessage } = {}) {
    const pol = policy();
    const msg = waMsg({ chat: WA.group, sender, body, ts: T, ...(quotedMessage ? { quotedMessage } : {}) });
    const raw = waRawFromMessage(msg);
    const event = { _id: EVENT_ID, kind: 'wa-message', source: 'injector', at: new Date(NOW), dedupeKey: waDedupeKey('chat:fake-group', raw), raw };
    const none = { findOne: async () => null, find: () => ({ sort: () => none.find(), limit: () => none.find(), toArray: async () => [] }) };
    const out = await intakeFacts(event, { trust: PARTNER, excluded: false }, undefined, { db: { collection: () => none }, directory: pol.directory, rules: pol.ruleset.rules, now: new Date(NOW) });
    assert.equal(out.ok, true, out.code);
    assert.equal(isView(out.facts.view), true, 'the view passes its closed schema');
    return { raw, view: out.facts.view, seen: out.facts.seen.messages };
  }

  test('intake names each mention in the text and the quoted text: never "@" and a number', async () => {
    const body = `@${digits(WA.partner)} and @${digits(WA.stranger)}, ask @${digits(WA.carlos)} or @${digits(WA.ottis)} (not @${digits(WA.excluded)})`;
    const quotedMessage = { id: `false_${WA.group}_ABCDEF0123456789_${WA.tester}`, body: `as @${digits(WA.tester)} said`, author: WA.tester, type: 'chat' };
    const { raw, view } = await viewOf({ body, quotedMessage });
    assert.equal(view.message.text, '@Fake Partner and @someone, ask @Carlos or @Ottis (not @someone)');
    assert.equal(view.message.quoted.text, 'as @Fake Tester said');
    assert.doesNotMatch(JSON.stringify(view), /@[0-9]{5,}|Fake Ex Name/);
    assert.equal(raw.body, body, 'the raw keeps the original');
  });

  test("the view hides a quote of an excluded person, or of no readable author, and keeps its key out of seen; Ottis's own shows", async () => {
    const key = 'ABCDEF0123456789';
    const excluded = await viewOf({ quotedMessage: { id: `false_${WA.group}_${key}_${WA.excluded}`, body: 'excluded private words', author: WA.excluded, type: 'chat' } });
    assert.deepEqual(excluded.view.message.quoted, { id: key, text: '[hidden]', from: null });
    assert.ok(!excluded.seen.some((m) => m.id === key));
    assert.doesNotMatch(JSON.stringify(excluded.view), /excluded private words|Fake Ex Name/);
    const unreadable = await viewOf({ quotedMessage: { id: key, body: 'who wrote this', type: 'chat' } });
    assert.deepEqual(unreadable.view.message.quoted, { id: key, text: '[hidden]', from: null });
    assert.ok(!unreadable.seen.some((m) => m.id === key));
    const own = await viewOf({ quotedMessage: { id: `true_${WA.group}_${key}`, body: 'I will check.', type: 'chat' } });
    assert.deepEqual(own.view.message.quoted, { id: key, text: 'I will check.', from: 'Ottis' });
    assert.ok(own.seen.some((m) => m.id === key));
  });

  test('the view drops format characters from the text and the quote; the joiner stays', async () => {
    const quotedMessage = { id: `false_${WA.group}_ABCDEF0123456789_${WA.tester}`, body: 'pay \u202eeno\u202c\u{E0041} now', author: WA.tester, type: 'chat' };
    const { view } = await viewOf({ body: 'Ottis, \u2066see\u2069 this\u200b \u{1F469}\u200d\u{1F4BB}', quotedMessage });
    assert.equal(view.message.text, 'Ottis, see this \u{1F469}\u200d\u{1F4BB}');
    assert.equal(view.message.quoted.text, 'pay eno now');
    assert.doesNotMatch(JSON.stringify(view), /[\u200b\u200e\u200f\u202a-\u202e\u2066-\u2069]|\u{E0041}/u);
  });

  test('the view: a phone-shaped name is null; a text at the bound is cut by code points', async () => {
    const numbered = await viewOf({ sender: WA.passallDm });
    assert.equal(numbered.view.sender.name, null);
    const long = await viewOf({ body: `${'a'.repeat(65535)}\u{1F600}` });
    assert.doesNotMatch(long.view.message.text, /\p{Cs}/u);
  });
});

// --- no_action and the handler set ------------------------------------------------------------------

describe('no_action', () => {
  test('keeps its reason on the claim and answers ok', async () => {
    const claim = { eventId: EVENT_ID, toolUseId: 'toolu_fake01' };
    const s = setup({ event: makeEvent({ claim }) });
    s.store.docs(ACTIONS).push({ eventId: EVENT_ID, toolUseId: 'toolu_fake01', tool: 'no_action', status: 'claimed', claim: { state: 'running' } });
    const r = await s.call('no_action', { reason: 'Just thanks; nothing to answer.' });
    assert.deepEqual(r.result, { is_error: false, content: { status: 'ok' } });
    assert.equal(s.store.docs(ACTIONS)[0].reason, 'Just thanks; nothing to answer.');
    s.store.failing.add(ACTIONS);
    assert.equal((await s.call('no_action', { reason: 'again' })).result.content.error, 'unavailable');
    const noClaim = setup();
    assert.equal((await noClaim.call('no_action', { reason: 'x' })).result.content.error, 'unavailable');
  });

  test('createHandlers holds the reads and no_action, frozen', () => {
    const h = createHandlers({ db: () => null, openwa: createFakeOpenWa(), raise: async () => true });
    for (const t of ['get_history', 'list_chats', 'no_action']) assert.equal(typeof h[t], 'function', t);
    assert.ok(Object.isFrozen(h));
  });
});
