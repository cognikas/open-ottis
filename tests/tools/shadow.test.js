// Shadow mode (docs/phase-3.md §4): the wrapper over the adapter, the real client with its sends off against the fake
// behind HTTP, and the send paths in shadow: each attempt drafted, never sent, with no key and no check; the action
// and the audit say drafted; the model gets the shape a live send gets and sessions are told it is a draft. Work made
// in shadow is stamped and never goes out in another mode. Offline: fakes only, servers on 127.0.0.1. Fake data only.
import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { auditOutcome, auditRefusal } from '../../tools/audit.ts';
import { toolError, toolOk } from '../../tools/errors.ts';
import { createEventHooks, SHADOW_EVENT_MESSAGE } from '../../tools/events/calls.ts';
import { claimCall, settleClaim } from '../../tools/events/claims.ts';
import { createIntake } from '../../tools/events/intake.ts';
import { TALK } from '../../tools/events/model.ts';
import { deriveSealKey, intakeSeal } from '../../tools/events/seal.ts';
import { runApproved } from '../../tools/handlers/approved.ts';
import { createAskSweep } from '../../tools/handlers/expiry.ts';
import { markInboxRead } from '../../tools/handlers/facts.ts';
import { TARGET_MAX } from '../../tools/handlers/limits.ts';
import { questionMatcher } from '../../tools/handlers/match.ts';
import { checkAtOf, createSendSweep, overallOf, settleEntry } from '../../tools/handlers/outcome.ts';
import { NOT_WAITING_MESSAGE, redecide } from '../../tools/handlers/send.ts';
import { shadowStamp } from '../../tools/handlers/shadow.ts';
import { createOpenWaClient } from '../../tools/openwa/client.ts';
import { createFakeOpenWa, createFakeWhatsApp, FAKE_API_KEY } from '../../tools/openwa/fake.ts';
import { startFakeOpenWaServer } from '../../tools/openwa/fake-server.ts';
import { createOpenWa, shadowOpenWa } from '../../tools/openwa/index.ts';
import { DRAFTED, OpenWaError } from '../../tools/openwa/types.ts';
import { createScheduler, ORPHAN_GRACE_MS } from '../../tools/scheduler.ts';
import { createMediaSweep, DRAFT_KEEP_MAX_BYTES } from '../../tools/session/media.ts';
import { createInboxRelease, OFFLINE_RULE } from '../../tools/session/release.ts';
import { approve, askEnv, partnerEvent } from './ask-helpers.js';
import { briefEnv, sentTexts } from './brief-helpers.js';
import { toolEnv } from './pending-helpers.js';
import { call, EVENT_ID, HASH_KEY, startApp, TOOL_USE_ID } from './helpers.js';
import { matches, sendEnv, WA, NOW } from './send-helpers.js';
import { FILES, sessionEnv, sessionPolicyDocs, SESSION } from './session-helpers.js';

const DM = '000000000000001@lid';
const GROUP = '120363000000000001@g.us';
const FAST = { send: 2000, read: 2000, health: 2000 };
const UNAVAILABLE = { status: 'failed', code: 'unavailable' };
const INVALID = { status: 'failed', code: 'invalid-input' };
const RECEIPT = { status: 'sent', message_ids: [] };
const DRAFT_MESSAGE = 'Shadow mode: kept as a draft, nothing was sent.';
const PDF = () => ({ bytes: new Uint8Array([1, 2, 3]), mime: 'application/pdf' });
const MIN = 60 * 1000;
const ACTOR = { kind: 'session', id: 'session:ottis', trust: 'internal-session' };

const servers = [];
after(() => Promise.all(servers.map((s) => s.close())));

const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
const shadowEnv = (opts = {}) => sendEnv({ wrapOpenwa: shadowOpenWa, ...opts, mode: 'shadow' });
const carlosEvent = (s, body, more = {}) => s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body, ...more });
const entries = (a) => a.sends.map((x) => [x.chatId, x.status, x.key ?? null]);
const alertsTo = (list) => async (type, ids) => (list.push({ type, ids }), true);

/** An action as a draft leaves it: drafted, no key, no sent time, no check. */
function assertDraft(a) {
  assert.equal(a.status, 'drafted');
  assert.ok(a.sends.length > 0 && a.sends.every((x) => x.status === 'drafted' && x.key === undefined && x.code === undefined));
  assert.deepEqual([a.sentKeys, a.sentAt, a.checkAt], [undefined, undefined, null]);
}

/** The send deps of a service in another mode, over the same data. */
const liveDeps = (s, over = {}) => ({ db: () => s.db, openwa: s.openwa, raise: async () => true, now: () => s.clock.now, mode: 'live', ...over });

/** The scheduler of a service in `mode`, over the send harness's data; `notices` records the expired-hold notices. */
function schedulerOf(s, db, policy, mode, notices = []) {
  const audits = [];
  const sched = createScheduler({
    db: () => db,
    policy: { state: () => ({ ok: true, snapshot: policy }) },
    audit: async (e) => void audits.push(e),
    raise: async () => true,
    sealKey: () => Buffer.alloc(32, 9),
    send: liveDeps(s, { db: () => db, mode }),
    notifyExpired: async (a) => void notices.push(a),
    now: () => s.clock.now,
  });
  return { sched, audits, notices };
}

describe('the outcome rules for a draft', () => {
  test('settled as drafted with no key; no check is scheduled; a real outcome outranks a draft', () => {
    const at = new Date(NOW);
    const entry = { chatId: 'chat:fake-group', op: 'text', bodyHash: 'h', at, status: 'sending' };
    const d = settleEntry(entry, DRAFTED);
    assert.deepEqual(d, { ...entry, status: 'drafted' });
    assert.equal(checkAtOf([d, d], at), null);
    const sent = { ...entry, status: 'sent', key: 'FA0000000000001' };
    const failed = { ...entry, status: 'failed', code: 'unavailable' };
    const unknown = { ...entry, status: 'unknown' };
    assert.deepEqual(overallOf([d, d]), { status: 'drafted', keys: [], code: null });
    assert.deepEqual(overallOf([failed, d]), { status: 'drafted', keys: [], code: null });
    assert.equal(overallOf([d, unknown]).status, 'unknown', 'one that may be real is checked');
    assert.deepEqual(overallOf([d, sent]), { status: 'sent', keys: [sent.key], code: null });
  });
});

describe('the shadow wrapper (the first layer)', () => {
  test('sendText, sendFile and forward are drafted and never reach the adapter under it; reads pass through', async () => {
    const wa = createFakeWhatsApp();
    wa.addChat(DM, 'Fake partner');
    wa.addChat(GROUP, 'Fake group');
    const inner = createFakeOpenWa(wa);
    const calls = [];
    const spied = Object.fromEntries(Object.entries(inner).map(([name, f]) => [name, (...args) => (calls.push(name), f(...args))]));
    const shadow = shadowOpenWa(spied);
    const key = wa.receive(DM, { body: 'hello', from: DM });

    assert.deepEqual(await shadow.sendText(DM, 'hi'), DRAFTED);
    assert.deepEqual(await shadow.sendText(DM, 'hi', { quoteKey: key }), DRAFTED);
    assert.deepEqual(await shadow.sendFile(DM, PDF(), { name: 'notes.pdf', caption: 'the notes' }), DRAFTED);
    assert.deepEqual(await shadow.forward({ from: DM, to: GROUP, key }), DRAFTED);
    // Checked as the adapter checks a send, still without it.
    assert.deepEqual(await shadow.sendText('not-a-chat', 'hi'), INVALID);
    assert.deepEqual(await shadow.sendText(DM, '  '), INVALID);
    assert.deepEqual(await shadow.sendFile(DM, { bytes: new Uint8Array(0), mime: 'application/pdf' }), INVALID);
    assert.deepEqual(await shadow.forward({ from: DM, to: GROUP, key: 'not-a-key' }), INVALID);
    assert.deepEqual(calls, []);
    assert.equal(wa.sends.length, 0);

    assert.deepEqual((await shadow.messages(DM)).map((m) => m.key), [key]);
    assert.ok((await shadow.chats()).some((c) => c.chat === GROUP));
    assert.equal(await shadow.health(), true);
    await assert.rejects(shadow.downloadMedia(DM, key), (e) => e instanceof OpenWaError && e.code === 'unknown-message');
    assert.deepEqual(calls, ['messages', 'chats', 'health', 'downloadMedia']);
    assert.equal(wa.sends.length, 0);
    assert.ok(Object.isFrozen(shadow));
  });
});

describe('the real client with its sends off (the second layer), against the fake behind HTTP', () => {
  async function fakeServer(opts) {
    const s = await startFakeOpenWaServer(opts);
    servers.push(s);
    s.wa.addChat(DM, 'Fake partner');
    s.wa.addChat(GROUP, 'Fake group');
    return s;
  }

  test('reads work; a send past the wrapper makes no request at all, and the fake records no send', async () => {
    const s = await fakeServer();
    const options = { baseUrl: s.url, session: 'ottis', apiKey: () => FAKE_API_KEY, requireFakeMarker: false, timeouts: FAST };
    const c = createOpenWaClient({ ...options, sendsOff: true });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const key = s.wa.receive(DM, { body: 'hello', from: DM });
    const photo = s.wa.receive(DM, { type: 'image', body: 'look', from: DM, media: { bytes: png, mime: 'image/png' } });
    assert.deepEqual((await c.messages(DM)).map((m) => m.key), [key, photo]);
    assert.ok((await c.chats()).some((x) => x.chat === GROUP));
    assert.deepEqual(await c.downloadMedia(DM, photo), { bytes: Buffer.from(png), mime: 'image/png' });
    assert.equal(await c.health(), true);

    const before = s.requests.length;
    assert.deepEqual(await c.sendText(DM, 'hi'), UNAVAILABLE);
    assert.deepEqual(await c.sendText(DM, 'hi', { quoteKey: key }), UNAVAILABLE);
    assert.deepEqual(await c.sendFile(DM, PDF(), { name: 'notes.pdf' }), UNAVAILABLE);
    assert.deepEqual(await c.forward({ from: DM, to: GROUP, key: photo }), UNAVAILABLE);
    assert.equal(s.requests.length, before, 'not even the history read a quote or a forward needs');
    assert.ok(s.requests.every((r) => r.method === 'GET'));
    assert.equal(s.wa.sends.length, 0);

    // The same server with sends on does take one: the zero above is the option's.
    assert.equal((await createOpenWaClient(options).sendText(DM, 'hi')).status, 'sent');
    assert.equal(s.wa.sends.length, 1);
  });

  test("createOpenWa in shadow: reads with the real key, sends drafted, nothing posted", async () => {
    const realKey = `fake-real-openwa-key-${'r'.repeat(12)}`;
    const s = await fakeServer({ apiKey: realKey });
    s.wa.state.marker = false; // as the real OpenWA answers
    const key = s.wa.receive(DM, { body: 'hello', from: DM });
    const openwa = createOpenWa({ mode: 'shadow', url: s.url, session: 'ottis' }, { apiKey: () => realKey });
    assert.deepEqual((await openwa.messages(DM)).map((m) => m.key), [key]);
    assert.equal(await openwa.health(), true);
    assert.deepEqual(await openwa.sendText(DM, 'hi', { quoteKey: key }), DRAFTED);
    assert.deepEqual(await openwa.sendFile(DM, PDF(), { name: 'notes.pdf' }), DRAFTED);
    assert.deepEqual(await openwa.forward({ from: DM, to: GROUP, key }), DRAFTED);
    assert.ok(s.requests.length > 0 && s.requests.every((r) => r.method === 'GET'));
    assert.ok(s.requests.filter((r) => r.withKey).every((r) => r.keyOk), 'the real key');
    assert.equal(s.wa.sends.length, 0);
  });

  test("shadow and live against the fake's marker: health fails and the key is never sent; once the marker is gone, the key goes", async () => {
    for (const mode of ['shadow', 'live']) {
      const realKey = `fake-real-openwa-key-${'r'.repeat(12)}`;
      const s = await fakeServer({ apiKey: realKey });
      const key = s.wa.receive(DM, { body: 'hello', from: DM });
      const openwa = createOpenWa({ mode, url: s.url, session: 'ottis' }, { apiKey: () => realKey });
      assert.equal(await openwa.health(), false, mode);
      await assert.rejects(openwa.messages(DM), (e) => e instanceof OpenWaError && e.code === 'unavailable', mode);
      await assert.rejects(openwa.chats(), (e) => e instanceof OpenWaError && e.code === 'unavailable', mode);
      if (mode === 'live') assert.deepEqual(await openwa.sendText(DM, 'hi'), UNAVAILABLE);
      assert.ok(s.requests.length > 0 && s.requests.every((r) => r.method === 'GET' && r.path === '/api/health' && !r.withKey), mode);
      assert.equal(s.wa.sends.length, 0);

      s.wa.state.marker = false;
      assert.equal(await openwa.health(), true, mode);
      assert.deepEqual((await openwa.messages(DM)).map((m) => m.key), [key]);
      assert.ok(s.requests.some((r) => r.withKey && r.keyOk), mode);
      // The marker back: refused again from the next health check on.
      s.wa.state.marker = true;
      assert.equal(await openwa.health(), false, mode);
      const keyed = s.requests.filter((r) => r.withKey).length;
      await assert.rejects(openwa.messages(DM), (e) => e instanceof OpenWaError, mode);
      assert.equal(s.requests.filter((r) => r.withKey).length, keyed, mode);
    }
    assert.throws(() => createOpenWa({ mode: 'other', url: 'http://127.0.0.1:1', session: 'ottis' }, { apiKey: () => 'x' }), /the mode must be fake, shadow or live/);
  });
});

describe('the model tools in shadow', () => {
  test("a send: the action is the draft (no key, no sent time, no check), stamped; the receipt is a live send's", async () => {
    const s = shadowEnv();
    const ev = carlosEvent(s, 'Ottis, what is pending?');
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Two fake items are pending.' }, ev);
    assert.deepEqual(ok(out), RECEIPT);
    const a = out.action();
    assertDraft(a);
    assert.equal(a.shadow, true);
    assert.deepEqual(entries(a), [['chat:fake-owner-main', 'drafted', null]]);
    assert.deepEqual([a.text, a.chatId, a.channel, a.ruleId], ['Two fake items are pending.', 'chat:fake-owner-main', 'whatsapp', 'rule:send.carlos-whatsapp']);
    assert.deepEqual([out.audit.drafted, out.audit.messageIds, out.audit.verdict], [true, [], 'allow']);
    assert.equal(auditOutcome(out.result, out.audit), 'drafted');
    assert.equal(s.wa.sends.length, 0);
  });

  test('confirm-to-carlos runs as live and is drafted too', async () => {
    const s = shadowEnv();
    const ev = carlosEvent(s, 'Ottis, dile a FAKE GROUP que la reunión es el viernes');
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'La reunión es el viernes.' }, ev);
    assert.deepEqual(ok(out), RECEIPT);
    const a = out.action();
    assertDraft(a);
    const [n] = a.notices;
    assert.deepEqual([n.kind, n.status, entries(n)], ['confirm', 'drafted', [['chat:fake-owner-main', 'drafted', null]]]);
    assert.deepEqual(out.audit.obligations, ['confirm-to-carlos']);
    assert.equal(s.wa.sends.length, 0);
  });

  test('both-carlos-numbers: one draft per number', async () => {
    const s = shadowEnv();
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: call the fake dentist today.' }, ev);
    assert.deepEqual(ok(out), RECEIPT);
    const a = out.action();
    assertDraft(a);
    assert.deepEqual(entries(a), [['chat:fake-owner-main', 'drafted', null], ['chat:fake-owner-second', 'drafted', null]]);
    assert.equal(a.messageCount, 2);
    assert.deepEqual(out.audit.obligations, ['verbatim', 'both-carlos-numbers', 'english']);
    assert.equal(s.wa.sends.length, 0);
  });

  test('relay: the original is read live, the forward and its confirmation are drafted', async () => {
    const s = shadowEnv();
    const m = s.message(WA.group, { body: 'The fake invoice is 40 soles.' });
    const ev = carlosEvent(s, 'Ottis, forward that to Fake Tester', { seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
    const out = await s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: 'chat:fake-tester' }, ev);
    assert.deepEqual(ok(out), RECEIPT);
    const a = out.action();
    assertDraft(a);
    assert.deepEqual([a.sends[0].op, a.text, a.source], ['forward', 'The fake invoice is 40 soles.', { chatId: 'chat:fake-group', key: m.key }]);
    assert.equal(a.notices[0].status, 'drafted');
    assert.equal(s.wa.sends.length, 0);
  });

  test('a draft counts for duplicates and rates as a send would', async () => {
    const s = shadowEnv();
    const ev = carlosEvent(s, 'Ottis, what is pending?');
    const input = { chat_id: 'chat:fake-owner-main', text: 'Two fake items are pending.' };
    ok(await s.call('send_message', input, ev));
    const again = await s.call('send_message', input, ev);
    assert.equal(again.result.content.error, 'duplicate');
  });

  test('drafts alone reach the per-chat rate: the next send to that chat is refused, and nothing was sent', async () => {
    const s = shadowEnv();
    const ev = carlosEvent(s, 'Ottis, what is pending?');
    const drafts = [];
    for (let i = 1; i <= TARGET_MAX; i++) {
      const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: `Fake pending item number ${i}.` }, ev);
      assert.deepEqual(ok(out), RECEIPT);
      drafts.push(out.action());
    }
    assert.ok(drafts.every((a) => a.status === 'drafted'));
    const over = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'One fake item too many.' }, ev);
    assert.equal(over.result.content.error, 'rate-limited');
    assert.equal(s.wa.sends.length, 0);
  });

  test('a held send released later is drafted; the redecision reads as a send', async () => {
    const s = shadowEnv();
    s.clock.now = new Date('2026-12-10T04:30:00Z');
    const ev = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Checked: all fine.', reply_to_id: ev.key }, ev, { toolUseId: 'toolu_held1' })).status, 'held');
    s.clock.now = new Date('2026-12-10T13:01:00Z');
    const out = await s.again(ev, 'toolu_held1', { mode: 'original' });
    assert.deepEqual(ok(out), RECEIPT);
    assertDraft(out.action());
    assert.equal(auditOutcome(out.result, out.audit), 'drafted');
    assert.equal(s.wa.sends.length, 0);
  });

  test('brief: delivered to Carlos as drafts; the receipt is the delivered one', async () => {
    const s = briefEnv({ wrapOpenwa: shadowOpenWa });
    s.seed(WA.group, 2);
    const out = await s.run('brief', { date: '2026-12-09' }, s.scheduleEvent());
    assert.deepEqual(ok(out), { delivered_to: 'carlos', chats: 1, condensed: 0, full: 1 });
    const a = s.mem.docs('ottistools_actions').find((x) => x.tool === 'brief');
    assert.ok(a.notices.length > 0 && a.notices.every((n) => n.status === 'drafted' && n.sends.length === 2 && n.sends.every((x) => x.status === 'drafted')));
    assert.deepEqual(out.audit, { drafted: true });
    assert.equal(s.wa.sends.length, 0);
  });

  test('ask_carlos: the question is drafted to both numbers and opens with no key, stamped and marked drafted; its audit says drafted', async () => {
    const s = askEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    const out = await s.ask({ question: 'Should I confirm the fake meeting for Friday?', options: ['Yes', 'No'] }, partnerEvent(s));
    assert.equal(ok(out).status, 'asked_carlos');
    const [q] = s.questions();
    assert.deepEqual([q.status, q.channel, q.sentKeys, q.recheck, q.shadow, q.drafted], ['open', 'whatsapp', [], false, true, true]);
    const [n] = out.action().notices;
    assert.deepEqual([n.kind, n.status, n.sends.map((x) => x.status)], ['question', 'drafted', ['drafted', 'drafted']]);
    assert.deepEqual([out.audit.drafted, out.audit.messageIds], [true, []]);
    assert.equal(s.wa.sends.length, 0);
  });
});

describe('the unknown-outcome sweep and drafts', () => {
  test('the sweep never touches a draft, even one with a check time on it; a due unknown attempt beside it is checked (the control)', async () => {
    const s = shadowEnv();
    const ev = carlosEvent(s, 'Ottis, dile a FAKE GROUP que la reunión es el viernes');
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'La reunión es el viernes.' }, ev);
    const due = new Date(NOW.getTime() - MIN);
    const actions = s.db.collection('ottistools_actions');
    await actions.updateOne({ _id: out.action()._id }, { $set: { checkAt: due } });
    const before = JSON.stringify(out.action());
    const alerts = [];
    // The sweep of a mode that reads history: a draft has no attempt left open for it.
    const sweep = createSendSweep({ db: () => s.db, openwa: s.openwa, mode: 'fake', raise: alertsTo(alerts), directory: () => s.dir, now: () => s.clock.now });
    s.clock.now = new Date(NOW.getTime() + 10 * MIN);
    assert.equal(await sweep.runOnce(), 0);
    assert.equal(JSON.stringify(out.action()), before, 'not taken, not checked, not changed');
    assert.deepEqual(alerts, []);

    // The control: one attempt that may have gone, due, not made in shadow.
    const at = new Date(NOW);
    await actions.insertOne({ _id: new ObjectId(), eventId: ev.id, toolUseId: 'toolu_control', tool: 'send_message', status: 'unknown', at, sends: [{ chatId: 'chat:fake-group', op: 'text', bodyHash: 'fake-hash', at, status: 'unknown' }], checkAt: due });
    assert.equal(await sweep.runOnce(), 1);
    const control = s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_control');
    assert.deepEqual([control.status, control.sends[0].status, control.sends[0].checked], ['failed', 'failed', true]);
    assert.equal(JSON.stringify(out.action()), before);
  });

  test('in shadow the sweep reads nothing: an open attempt, unknown or sending, is closed as drafted, with no alert', async () => {
    const reads = [];
    const s = shadowEnv({
      wrapOpenwa: (o) => {
        const sh = shadowOpenWa(o);
        return { ...sh, sendText: async () => ({ status: 'unknown' }), messages: (...a) => (reads.push(a), sh.messages(...a)) };
      },
    });
    const ev = s.event('reminder', { chat: 'chat:fake-owner-main', addressed: true });
    const out = await s.call('send_message', { chat_id: 'chat:fake-owner-main', text: 'Reminder: call the fake dentist today.' }, ev);
    assert.equal(ok(out).status, 'unknown');
    const actions = s.db.collection('ottistools_actions');
    // As a crash between the record and the send leaves it.
    await actions.updateOne({ _id: out.action()._id }, { $set: { 'sends.1.status': 'sending' } });
    assert.deepEqual(out.action().sends.map((x) => x.status), ['unknown', 'sending']);
    const alerts = [];
    const sweep = createSendSweep({ db: () => s.db, openwa: s.openwa, mode: 'shadow', raise: alertsTo(alerts), directory: () => s.dir, now: () => s.clock.now });
    s.clock.now = new Date(NOW.getTime() + 5 * MIN);
    assert.equal(await sweep.runOnce(), 1);
    const a = out.action();
    assert.deepEqual([a.status, a.checkAt, a.sends.map((x) => [x.status, x.checked, x.key ?? null])], ['drafted', null, [['drafted', true, null], ['drafted', true, null]]]);
    assert.deepEqual([reads, alerts, s.wa.sends.length], [[], [], 0]);
    assert.equal(await sweep.runOnce(), 0, 'closed once');
  });
});

describe('the sweep outside shadow', () => {
  test('it reads the stamp: an open attempt on an action made in shadow is closed as drafted, unread; one not made in shadow is checked', async () => {
    const reads = [];
    const s = sendEnv({ mode: 'live', wrapOpenwa: (o) => ({ ...o, messages: (...a) => (reads.push(a), o.messages(...a)) }) });
    const at = new Date(NOW.getTime() - 2 * MIN);
    const open = (toolUseId, more = {}) => ({ _id: new ObjectId(), eventId: 'evt:20261209-fakesweep01', toolUseId, tool: 'send_message', status: 'unknown', at, sends: [{ chatId: 'chat:fake-group', op: 'text', bodyHash: 'fake-hash', at, status: 'unknown' }], checkAt: new Date(NOW.getTime() - MIN), ...more });
    const actions = s.db.collection('ottistools_actions');
    await actions.insertOne(open('toolu_shadow', { shadow: true }));
    await actions.insertOne(open('toolu_live'));
    const alerts = [];
    const sweep = createSendSweep({ db: () => s.db, openwa: s.openwa, mode: 'live', raise: alertsTo(alerts), directory: () => s.dir, now: () => s.clock.now });
    assert.equal(await sweep.runOnce(), 2);
    const [made, plain] = ['toolu_shadow', 'toolu_live'].map((id) => s.mem.docs('ottistools_actions').find((a) => a.toolUseId === id));
    assert.deepEqual([made.status, made.checkAt, made.sends[0].status, made.sends[0].checked], ['drafted', null, 'drafted', true]);
    assert.deepEqual([plain.status, plain.sends[0].status], ['failed', 'failed']);
    assert.equal(reads.length, 1, 'only the one not made in shadow was read');
    assert.deepEqual(alerts.map((a) => a.type), ['tools.send-unknown']);
  });
});

describe('work made in shadow: stamped, and never out in another mode', () => {
  test('the stamp is shadow mode\'s only, and a site with no mode fails loudly', () => {
    assert.deepEqual([shadowStamp('shadow'), shadowStamp('live'), shadowStamp('fake')], [{ shadow: true }, {}, {}]);
    for (const bad of [undefined, null, 'dry', 'Shadow']) assert.throws(() => shadowStamp(bad), TypeError, String(bad));
  });

  test('a claim made in shadow is stamped, none otherwise; a drafted result is kept as such, and its repeat is audited drafted', async () => {
    const recorder = (first = null) => {
      const calls = [];
      const coll = {
        insertOne: async (doc) => {
          calls.push(['insert', doc]);
          if (first) throw Object.assign(new Error('fake duplicate'), { code: 11000 });
        },
        findOne: async () => first,
        updateOne: async (filter, update) => (calls.push(['update', update]), { modifiedCount: 1 }),
      };
      return { calls, db: { collection: () => coll } };
    };
    const key = { eventId: EVENT_ID, toolUseId: TOOL_USE_ID };
    for (const [mode, stamped] of [['shadow', true], ['live', false], ['fake', false]]) {
      const r = recorder();
      assert.deepEqual(await claimCall(r.db, { ...key, tool: 'send_message', by: 'fake-token', now: new Date(NOW), stamp: shadowStamp(mode) }), { state: 'claimed' });
      assert.equal(r.calls[0][1].shadow === true, stamped, mode);
      assert.equal('shadow' in r.calls[0][1], stamped, mode);
    }
    const settled = recorder();
    await settleClaim(settled.db, key, toolOk(RECEIPT), new Date(NOW), true);
    await settleClaim(settled.db, key, toolOk(RECEIPT), new Date(NOW));
    assert.deepEqual(settled.calls.map(([, u]) => u[0].$set['claim.drafted']), [true, undefined]);
    const replay = (claim) => claimCall(recorder({ tool: 'send_message', claim, result: toolOk(RECEIPT) }).db, { ...key, tool: 'send_message', by: 'fake-token', now: new Date(NOW) });
    assert.deepEqual(await replay({ state: 'settled', drafted: true }), { state: 'replay', result: toolOk(RECEIPT), drafted: true });
    assert.deepEqual(await replay({ state: 'settled' }), { state: 'replay', result: toolOk(RECEIPT), drafted: false });

    // Through /call: a drafted call is settled with drafted; its repeat is audited drafted, as a replay.
    const kept = [];
    const known = {
      check: async () => ({ ok: true, event: { id: EVENT_ID, claim: key }, actor: ACTOR }),
      settle: async (_input, result, drafted) => void kept.push([result, drafted]),
    };
    const handlers = { send_message: async () => ({ result: toolOk(RECEIPT), audit: { verdict: 'allow', drafted: true } }) };
    const envelope = { event_id: EVENT_ID, tool_use_id: TOOL_USE_ID, name: 'send_message', input: { chat_id: 'chat:fake-family', text: 'Fake' } };
    const t = await startApp({ events: known, handlers });
    try {
      await call(t, envelope);
      assert.deepEqual(kept, [[toolOk(RECEIPT), true]]);
    } finally {
      await t.close();
    }
    for (const [drafted, outcome] of [[true, 'drafted'], [false, 'ok']]) {
      const r = await startApp({ events: { check: async () => ({ ok: true, replay: toolOk(RECEIPT), actor: ACTOR, drafted }) } });
      try {
        assert.deepEqual((await call(r, envelope)).json, toolOk(RECEIPT));
        const [entry] = r.docs('ottistools_audit').filter((d) => d.type === 'tool.call');
        assert.deepEqual([entry.outcome, entry.replay, entry.step], [outcome, true, 'event']);
      } finally {
        await r.close();
      }
    }
  });

  test('a hold made in shadow: outside shadow redecide refuses it, and the scheduler expires it at once, untold and never released', async () => {
    const s = shadowEnv();
    s.clock.now = new Date('2026-12-10T04:30:00Z');
    const ev = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?' });
    assert.equal(ok(await s.call('send_message', { chat_id: 'chat:fake-group', text: 'Checked: all fine.', reply_to_id: ev.key }, ev, { toolUseId: 'toolu_held1' })).status, 'held');
    const held = () => s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'toolu_held1');
    assert.deepEqual([held().status, held().shadow], ['held', true]);
    s.clock.now = new Date('2026-12-10T13:01:00Z'); // due

    const action = { eventId: ev.id, toolUseId: 'toolu_held1' };
    const again = await redecide(liveDeps(s), { action, event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim: null }, as: { mode: 'original' }, policy: { ruleset: s.ruleset, directory: s.dir }, now: s.clock.now });
    assert.deepEqual(again.result, toolError('unavailable', NOT_WAITING_MESSAGE));
    assert.equal(held().status, 'held');

    s.mem.db.databaseName = 'ottis_test';
    const { sched, audits, notices } = schedulerOf(s, s.db, { ruleset: s.ruleset, directory: s.dir }, 'live');
    const sum = await sched.pass();
    assert.deepEqual([sum.released, sum.heldExpired], [0, 1]);
    assert.deepEqual([held().status, held().code, held().holdExpired], ['expired', 'shadow', undefined]);
    await sched.pass();
    assert.deepEqual(notices, [], 'the owner never saw it, so is not told');
    assert.deepEqual(audits.filter((e) => e.type.startsWith('action.')).map((e) => [e.type, e.toolUseId]), [['action.hold-expired', 'toolu_held1']]);
    assert.equal(s.wa.sends.length, 0);
  });

  test('an approval made in shadow: in shadow it runs (drafted); in another mode it is never run, and the ask sweep there expires it with its action', async () => {
    async function approval(s) {
      const ref = 'ref:abcdefabcdef';
      const ev = s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, post the fake menu in that other group', seenChats: [{ ref, waId: WA.offList }] });
      assert.equal(ok(await s.call('send_message', { chat_id: ref, text: 'The fake menu is ready.' }, ev, { toolUseId: 'toolu_appr' })).status, 'awaiting_approval');
      const p = s.approvals().find((x) => x.toolUseId === 'toolu_appr');
      approve(s, p);
      return { ev, p, action: () => s.actionOf(ev.id, 'toolu_appr') };
    }
    const pickup = (s, ev, mode) => {
      const audits = [];
      const deps = { send: { ...s.deps, onAsk: s.hook, mode }, audit: async (e) => void audits.push(e), eventOf: async (_db, id) => (id === ev.id ? { id, doc: ev.doc, actor: ev.actor, claim: null } : null), clock: () => s.clock.now, failures: new Map() };
      return { audits, run: () => runApproved(deps, s.db, s.policy, s.clock.now) };
    };

    const s = askEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    const { ev, p, action } = await approval(s);
    assert.deepEqual([p.shadow, action().shadow, action().status], [true, true, 'awaiting-approval']);
    assert.equal(await pickup(s, ev, 'live').run(), 0);
    const live = liveDeps(s, { onAsk: s.hook });
    const again = await redecide(live, { action: { eventId: ev.id, toolUseId: 'toolu_appr' }, event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim: null }, as: { mode: 'carlos', approvalId: p._id }, policy: s.policy, now: s.clock.now });
    assert.deepEqual(again.result, toolError('unavailable', NOT_WAITING_MESSAGE));
    assert.deepEqual([p.status, action().status], ['approved', 'awaiting-approval'], 'not claimed, not run');
    assert.equal(await s.sweep.runOnce(), 0, 'in shadow it waits its 24 h');
    const audits = [];
    const sweep = createAskSweep({ db: () => s.db, audit: async (e) => void audits.push(e), mode: 'live', now: () => s.clock.now });
    assert.equal(await sweep.runOnce(), 1);
    assert.deepEqual([p.status, action().status], ['expired', 'expired']);
    assert.deepEqual(audits.map((e) => [e.type, e.approvalId]), [['approval.expired', p._id]]);
    assert.equal(s.wa.sends.length, 0);

    // The control: in shadow the same approval runs, drafted.
    const c = askEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    const ran = await approval(c);
    const k = pickup(c, ran.ev, 'shadow');
    assert.equal(await k.run(), 1);
    assert.deepEqual([ran.p.status, ran.action().status, k.audits.map((e) => e.outcome)], ['executed', 'drafted', ['drafted']]);
    assert.equal(c.wa.sends.length, 0);
  });

  test('a question made in shadow: in shadow matched by its ref, never by the next message (it was drafted); in another mode never matched, and the ask sweep expires it', async () => {
    const s = askEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    ok(await s.ask({ question: 'Should I confirm the fake meeting for Friday?', options: ['Yes', 'No'] }, partnerEvent(s)));
    const [q] = s.questions();
    assert.deepEqual([q.shadow, q.drafted], [true, true]);
    const policy = { state: () => ({ ok: true, snapshot: s.policy }) };
    const liveMatch = questionMatcher({ send: { ...s.deps, onAsk: s.hook, mode: 'live' }, audit: async () => 'written', policy, sealKey: () => Buffer.alloc(32), loadEvent: async () => null });
    const inLive = (a) => liveMatch({ db: s.db, event: a.event, actor: a.actor, view: a.view, directory: s.dir, now: s.clock.now });

    assert.equal(await s.answer('Yes, confirm it.').match(), null, 'not by the next message');
    const byRef = s.answer(`${q.ref} yes`);
    assert.equal(await inLive(byRef), null, 'not even by its ref in another mode');
    assert.equal(await inLive(s.answer('Yes, confirm it.')), null);
    const m = await byRef.match();
    assert.equal(m?.questionId, q._id);
    assert.equal(m.answersQuestion?.matched_by, 'ref');
    assert.equal(s.mem.docs('ottistools_actions').find((a) => a.toolUseId === 'code:answer')?.shadow, true, 'the answer row is stamped');

    assert.equal(await s.sweep.runOnce(), 0);
    const sweep = createAskSweep({ db: () => s.db, audit: async () => 'written', mode: 'live', now: () => s.clock.now });
    assert.equal(await sweep.runOnce(), 1);
    assert.equal(q.status, 'expired');

    // The control: the same question, not drafted, is the owner's next message's.
    const c = askEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    ok(await c.ask({ question: 'Should I confirm the fake meeting for Friday?', options: ['Yes', 'No'] }, partnerEvent(c)));
    await c.db.collection('ottistools_questions').updateOne({ _id: c.questions()[0]._id }, { $unset: { drafted: '' } });
    assert.equal((await c.answer('Yes, confirm it.').match())?.answersQuestion?.matched_by, 'next-message');
  });

  test('a relay held in shadow for an offline session: never released by a read in another mode; the scheduler there expires it', async () => {
    const t = await sessionEnv({ wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    try {
      const sealKey = deriveSealKey(HASH_KEY);
      const m = t.s.message(WA.group, { body: 'Fake update for the builder.' });
      const ev = t.s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body: 'Ottis, pass that to fake-builder', seenMore: [{ id: m.key, chatId: 'chat:fake-group' }] });
      const stored = t.events().find((e) => e._id === ev.id);
      stored.source = 'listener';
      stored.seal = { intake: intakeSeal(sealKey, stored) };
      const row = (await t.s.call('relay', { from_chat: 'chat:fake-group', message_id: m.key, to: SESSION }, ev)).action();
      assert.deepEqual([row.status, row.ruleId, row.shadow], ['held', OFFLINE_RULE, true]);

      await markInboxRead(t.db, SESSION, t.s.clock.now);
      const send = liveDeps(t.s, { db: () => t.db, mediaDir: t.mediaDir });
      const release = createInboxRelease({ db: () => t.db, send, audit: async () => 'written', policy: { state: () => t.policy }, sealKey: () => sealKey, now: () => t.s.clock.now });
      assert.equal(await release.kick(SESSION), 0);
      assert.deepEqual([row.status, t.items()], ['held', []]);

      const { sched } = schedulerOf(t.s, t.db, t.policy.snapshot, 'live');
      assert.equal((await sched.pass()).heldExpired, 1);
      assert.deepEqual([row.status, row.code], ['expired', 'shadow']);
      assert.equal(await release.kick(SESSION), 0);
      assert.deepEqual(t.items(), []);
    } finally {
      await t.close();
    }
  });
});

describe('reminders set in shadow', () => {
  const DUE = '2026-12-09T16:00:00.000Z'; // 11:00 local
  const AFTER = new Date('2026-12-09T16:01:00.000Z');
  const ask = (s) => s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, remind me about the fake invoice' });
  const set = (s, ev, topic = 'invoice', as) => s.run('set_reminder', { topic, due_at: DUE, note: `Follow up on the fake ${topic}` }, ev, { as });
  const fired = (s) => s.events().filter((e) => e.kind === 'reminder');

  test('in shadow a reminder is stamped and fires as now; a replacement takes the stamp of the mode it is set in', async () => {
    const s = toolEnv({ mode: 'shadow' });
    const ev = ask(s);
    const id = ok(await set(s, ev)).reminder_id;
    assert.equal(s.reminders()[0].shadow, true);
    assert.equal(ok(await set(s, ev, 'invoice', 'live')).reminder_id, id);
    assert.equal(s.reminders()[0].shadow, undefined, 'its note is now one set outside shadow');
    assert.equal(ok(await set(s, ev)).reminder_id, id);
    assert.equal(s.reminders()[0].shadow, true);

    s.clock.now = AFTER;
    assert.deepEqual(await s.scheduler().pass().then((x) => [x.fired, x.expired]), [1, 0]);
    const [e] = fired(s);
    assert.deepEqual([fired(s).length, e.raw.note, e.status, e.shadow], [1, 'Follow up on the fake invoice', 'new', true]);
    assert.deepEqual([s.reminders()[0].status, s.reminders()[0].firedEventId], ['fired', e._id]);
    s.clock.now = new Date(AFTER.getTime() + ORPHAN_GRACE_MS + 1000);
    await s.scheduler().pass();
    assert.deepEqual([e.status, s.reminders()[0].status], ['new', 'fired'], 'in shadow its event waits for the loop');
  });

  test('outside shadow one set in shadow expires at once and never fires, with no alert or notice; one set there fires', async () => {
    const s = toolEnv({ mode: 'shadow' });
    const ev = ask(s);
    ok(await set(s, ev));
    ok(await set(s, ev, 'contract', 'live'));
    const [shadowMade, liveMade] = s.reminders();
    assert.deepEqual([shadowMade.shadow, liveMade.shadow], [true, undefined]);

    assert.deepEqual(await s.scheduler('live').pass().then((x) => [x.fired, x.expired]), [0, 1], 'expired before its due time');
    assert.deepEqual([shadowMade.status, liveMade.status], ['expired', 'scheduled']);
    s.clock.now = AFTER;
    assert.deepEqual(await s.scheduler('live').pass().then((x) => [x.fired, x.expired]), [1, 0]);
    assert.deepEqual(fired(s).map((e) => [e.raw.reminderId, e.shadow]), [[liveMade._id, undefined]]);
    assert.deepEqual([shadowMade.status, liveMade.status], ['expired', 'fired']);
    assert.deepEqual([s.alerts, s.notices], [[], []]);
  });

  test('outside shadow one fired in shadow whose event still waits (the loop stopped) is dropped, with its reminder', async () => {
    const s = toolEnv({ mode: 'shadow' });
    ok(await set(s, ask(s)));
    s.clock.now = AFTER;
    assert.equal((await s.scheduler().pass()).fired, 1);
    const [e] = fired(s);
    s.clock.now = new Date(AFTER.getTime() + ORPHAN_GRACE_MS + 1000);
    await s.scheduler('live').pass();
    assert.deepEqual([e.status, s.reminders()[0].status], ['expired', 'expired']);
    assert.deepEqual([fired(s).length, s.alerts, s.notices], [1, [], []]);
  });
});

describe('events the tools insert in shadow', () => {
  const SEAL = Buffer.alloc(32, 7);
  const policyOf = (s) => ({ state: () => ({ ok: true, snapshot: { ruleset: s.ruleset, directory: s.dir } }) });

  /** The event step's db over the harness's: findOneAndUpdate returns only what its projection names, as Mongo does. */
  function stepDb(mem) {
    const collection = (name) => {
      const c = mem.db.collection(name);
      return {
        ...c,
        async findOneAndUpdate(filter, update, opts = {}) {
          const d = mem.docs(name).find((x) => matches(x, filter));
          if (!d) return null;
          await c.updateOne({ _id: d._id }, update);
          const p = opts.projection;
          return p ? Object.fromEntries(Object.entries(d).filter(([k]) => k === '_id' || p[k] === 1)) : { ...d };
        },
      };
    };
    return { collection, databaseName: 'ottis_fake' };
  }

  /** A reminder event taken by the loop (leased, its intake sealed), stamped or not. */
  function takenReminder(s, stamped) {
    const ev = s.event('reminder', { chat: 'chat:fake-group', raw: { topic: 'invoice', note: 'Tell the group the fake invoice is paid', reminderId: 'rem:fake1' } });
    const stored = s.mem.docs('events').find((e) => e._id === ev.id);
    Object.assign(stored, { lease: { by: 'fake-token-1', until: new Date(NOW.getTime() + 5 * MIN) }, ...(stamped ? { shadow: true } : {}) });
    stored.seal = { intake: intakeSeal(SEAL, stored) };
    return stored;
  }
  const step = (s, mode) => createEventHooks({ db: () => stepDb(s.mem), policy: policyOf(s), raise: async () => true, audit: async () => 'written', sealKey: () => SEAL, mode });
  const input = (id, kind, tool, n = 1) => ({ eventId: id, toolUseId: `toolu_step${n}`, tool, kind, caller: { id: 'fake-token-1', kind: 'loop' }, now: NOW });

  test('the morning brief and reminder events are stamped in shadow, and in no other mode', async () => {
    for (const [mode, stamp] of [['shadow', true], ['live', undefined], ['fake', undefined]]) {
      const s = toolEnv({ mode, morningBrief: '07:30' });
      s.clock.now = new Date('2026-12-09T12:30:00.000Z'); // 07:30 local
      assert.equal((await s.scheduler().pass()).brief, true, mode);
      const [e] = s.events().filter((x) => x.kind === 'schedule');
      assert.deepEqual([e.source, e.shadow], ['tools', stamp], mode);
    }
  });

  test("a talk line taken in by intake in shadow becomes a stamped event; in another mode not", async () => {
    for (const [mode, stamp] of [['shadow', true], ['live', undefined]]) {
      const s = sendEnv({ mode });
      s.mem.docs(TALK).push({ _id: new ObjectId(), userId: s.carlosUser.toHexString(), text: 'Ottis, what is on my list?', at: new Date(NOW.getTime() - MIN) });
      const intake = createIntake({ db: () => s.db, policy: policyOf(s), audit: async () => 'written', sealKey: () => SEAL, now: () => s.clock.now, mode, openwa: s.openwa });
      assert.equal(await intake.pollTalk(), 1, mode);
      const [e] = s.mem.docs('events');
      assert.deepEqual([e.kind, e.source, e.shadow], ['carlos-session', 'tools', stamp], mode);
    }
  });

  test('outside shadow no act runs under a stamped event: the model is told, nothing is claimed, the event is closed; reads still run', async () => {
    const s = sendEnv({ mode: 'live' });
    const stored = takenReminder(s, true);
    const hooks = step(s, 'live');
    assert.equal((await hooks.check(input(stored._id, 'read', 'get_history', 1))).ok, true);
    assert.deepEqual(await hooks.check(input(stored._id, 'act', 'send_message', 2)), { ok: false, code: 'unavailable', message: SHADOW_EVENT_MESSAGE });
    assert.deepEqual([stored.status, stored.outcome, stored.lease], ['failed', { kind: 'failed', code: 'shadow' }, null]);
    assert.deepEqual(s.mem.docs('ottistools_actions').filter((a) => a.eventId === stored._id), [], 'no claim');
    assert.equal((await hooks.check(input(stored._id, 'act', 'ask_carlos', 3))).code, 'no-event', 'closed: nothing more runs under it');
  });

  test('an unstamped event acts outside shadow (the control), and a stamped one acts in shadow', async () => {
    const live = sendEnv({ mode: 'live' });
    const plain = takenReminder(live, false);
    const r = await step(live, 'live').check(input(plain._id, 'act', 'send_message'));
    assert.deepEqual([r.ok, r.event?.claim], [true, { eventId: plain._id, toolUseId: 'toolu_step1' }]);
    assert.equal(plain.status, 'taken');

    const shadow = sendEnv({ mode: 'shadow' });
    const stamped = takenReminder(shadow, true);
    const r2 = await step(shadow, 'shadow').check(input(stamped._id, 'act', 'send_message'));
    assert.equal(r2.ok, true);
    assert.equal(shadow.mem.docs('ottistools_actions').find((a) => a.eventId === stamped._id)?.shadow, true);
  });

  test('outside shadow a stamped talk event answers no question; an unstamped one does', async () => {
    const s = askEnv({ mode: 'live' });
    ok(await s.ask({ question: 'Should I confirm the fake meeting for Friday?', options: ['Yes', 'No'] }, partnerEvent(s)));
    const [q] = s.questions();
    const stamped = s.answer(`${q.ref} yes`, { talk: true });
    stamped.event.shadow = true;
    assert.equal(await stamped.match(), null);
    assert.equal((await s.answer(`${q.ref} yes`, { talk: true }).match())?.questionId, q._id);
  });
});

describe('pending items and the brief', () => {
  test("a pending item added in shadow is stamped; joined outside shadow with the same summary, it is that mode's", async () => {
    const s = toolEnv({ mode: 'shadow' });
    const ev = s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'please call me about the fake invoice' });
    const add = (quote, as) => s.run('add_pending', { summary: 'Fake partner wants a call about the fake invoice', reason_quote: quote }, ev, { as });
    const id = ok(await add('call me about the fake invoice')).pending_id;
    assert.equal(s.pending()[0].shadow, true);
    assert.equal(ok(await add('please call me', 'live')).pending_id, id);
    assert.deepEqual([s.pending().length, s.pending()[0].shadow, s.pending()[0].reasons.length], [1, undefined, 2]);
  });

  test('outside shadow the brief leaves out pending items and reminders made in shadow; in shadow it holds them', async () => {
    const seed = (s) => {
      s.mem.docs('ottistools_pending').push({ _id: 'pend:fake1', chatId: 'chat:fake-group', summary: 'Shadow item on the fake invoice', reasons: [], status: 'open', at: NOW, shadow: true });
      s.mem.docs('ottistools_pending').push({ _id: 'pend:fake2', chatId: 'chat:fake-group', summary: 'Live item on the fake contract', reasons: [], status: 'open', at: NOW });
      s.mem.docs('ottistools_reminders').push({ _id: 'rem:fake1', chatId: 'chat:fake-tester', topic: 'invoice', note: 'Shadow note on the fake invoice', status: 'scheduled', dueAt: new Date('2026-12-09T18:00:00.000Z'), shadow: true });
      s.mem.docs('ottistools_reminders').push({ _id: 'rem:fake2', chatId: 'chat:fake-tester', topic: 'contract', note: 'Live note on the fake contract', status: 'scheduled', dueAt: new Date('2026-12-09T19:00:00.000Z') });
    };
    const ALL = ['Shadow item on the fake invoice', 'Live item on the fake contract', 'Shadow note on the fake invoice', 'Live note on the fake contract'];
    const live = briefEnv({ mode: 'live' });
    seed(live);
    ok(await live.run('brief', { date: '2026-12-09' }, live.scheduleEvent()));
    const text = sentTexts(live).join('\n');
    assert.deepEqual(ALL.map((w) => text.includes(w)), [false, true, false, true]);

    // The filter only: this harness's sends are not drafted.
    const shadow = briefEnv({ mode: 'shadow' });
    seed(shadow);
    ok(await shadow.run('brief', { date: '2026-12-09' }, shadow.scheduleEvent()));
    const all = sentTexts(shadow).join('\n');
    assert.deepEqual(ALL.map((w) => all.includes(w)), [true, true, true, true]);
  });
});

describe('the session API in shadow', () => {
  const TEXT = 'Fake status: the fake build is green.';
  async function withSession(opts, fn) {
    const t = await sessionEnv({ ...opts, wrapOpenwa: shadowOpenWa, mode: 'shadow' });
    try {
      await fn(t);
    } finally {
      await t.close();
    }
  }

  test('a post is answered 200 as a draft, and so is its status; its row is the draft, stamped; its audit entry says drafted', async () => {
    await withSession({}, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json, { status: 'drafted', request_id: r.json.request_id, message: DRAFT_MESSAGE });
      const row = t.actions().find((a) => a.eventId === r.json.request_id);
      assertDraft(row);
      assert.equal(row.shadow, true);
      const entry = t.audits.find((a) => a.type === 'session.call' && a.request === 'post');
      assert.deepEqual([entry.status, entry.outcome, entry.messageIds], [200, 'drafted', []]);
      assert.deepEqual((await t.postStatus(r.json.request_id)).json, { request_id: r.json.request_id, status: 'drafted', message: DRAFT_MESSAGE });
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test("a file post: answered as a draft; its upload is kept for review, past the sweep and outside the waiting cap; its audit entry says drafted", async () => {
    await withSession({}, async (t) => {
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.equal(r.status, 200, r.text);
      assert.deepEqual([r.json.status, r.json.message], ['drafted', DRAFT_MESSAGE]);
      const [doc] = t.mediaDocs();
      assert.deepEqual([doc.kind, doc.draft, doc.gone], ['upload', true, undefined]);
      assert.ok(existsSync(join(t.mediaDir, doc.file)), 'the file is kept');
      const entry = t.audits.find((a) => a.type === 'session.call' && a.request === 'post-file');
      assert.deepEqual([entry.status, entry.outcome, entry.mediaId], [200, 'drafted', doc._id]);
      await createMediaSweep({ dir: t.mediaDir, db: () => t.db, now: () => t.s.clock.now }).runOnce();
      assert.deepEqual([doc.gone, existsSync(join(t.mediaDir, doc.file))], [undefined, true], 'the sweep passes it by');
      // A draft does not wait for the owner: it never fills the waiting cap.
      await t.db.collection('ottistools_media').updateOne({ _id: doc._id }, { $set: { size: 64 * 1024 * 1024 } });
      assert.equal((await t.postFile({ chat_id: 'chat:fake-group', name: 'fake two.pdf' }, Buffer.concat([FILES.pdf, Buffer.from('2')]))).status, 200);
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test("kept drafts have a byte cap: a draft that would pass it has its upload deleted as before, noted on its post row", async () => {
    await withSession({}, async (t) => {
      const row = (r) => t.actions().find((a) => a.eventId === r.json.request_id);
      const first = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, FILES.pdf);
      assert.equal(first.json.status, 'drafted');
      const [kept] = t.mediaDocs();
      assert.deepEqual([kept.draft, row(first).draftFileKept], [true, undefined]);
      // The kept drafts now hold the cap all but a byte (as recorded; the file itself stays small).
      await t.db.collection('ottistools_media').updateOne({ _id: kept._id }, { $set: { size: DRAFT_KEEP_MAX_BYTES - 1 } });
      const second = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake two.pdf' }, Buffer.concat([FILES.pdf, Buffer.from('2')]));
      assert.deepEqual([second.status, second.json.status, second.json.message], [200, 'drafted', DRAFT_MESSAGE]);
      const over = t.mediaDocs().find((d) => d._id !== kept._id);
      assert.deepEqual([over.draft, over.gone instanceof Date, existsSync(join(t.mediaDir, over.file))], [undefined, true, false]);
      assert.equal(row(second).draftFileKept, false);
      assert.deepEqual([kept.draft, kept.gone, existsSync(join(t.mediaDir, kept.file))], [true, undefined, true], 'the first stays');
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test("a question to Carlos opens with no key; his yes to it by its ref drafts the post; the redecision's audit says drafted", async () => {
    await withSession({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.json.status, 'asked_carlos');
      const [q] = t.questions();
      assert.deepEqual([q.status, q.channel, q.sentKeys, q.recheck, q.shadow, q.drafted], ['open', 'whatsapp', [], false, true, true]);
      const row = () => t.actions().find((a) => a.eventId === r.json.request_id);
      const question = row().notices.find((n) => n.kind === 'question');
      assert.deepEqual([question.status, question.sends.map((x) => x.status)], ['drafted', ['drafted', 'drafted']]);

      assert.equal((await t.answer(`${q.ref} yes`))?.handled, true);
      assertDraft(row());
      const redecided = t.audits.find((a) => a.type === 'action.redecided');
      assert.deepEqual([redecided.by, redecided.outcome, redecided.messageIds], ['question', 'drafted', []]);
      assert.equal(t.actions().find((a) => a.toolUseId === 'code:answer')?.outcome, 'drafted');
      assert.equal((await t.postStatus(r.json.request_id)).json.status, 'drafted');
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test('ask-carlos: the question opens with no key to recheck, stamped with its row; its audit entry says drafted; nothing is sent', async () => {
    await withSession({}, async (t) => {
      const r = await t.ask({ text: 'May I merge the fake branch today?' });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual([r.json.status, r.json.message], ['asked', DRAFT_MESSAGE]);
      const [q] = t.questions();
      assert.deepEqual([q.status, q.sessionId, q.sentKeys, q.recheck, q.shadow], ['open', SESSION, [], false, true]);
      assert.equal(t.actions().find((a) => a.tool === 'ask-carlos')?.shadow, true);
      const entry = t.audits.find((a) => a.type === 'session.call' && a.request === 'ask-carlos');
      assert.deepEqual([entry.status, entry.outcome, entry.questionId], [200, 'drafted', q._id]);
      assert.equal(t.s.wa.sends.length, 0);
    });
  });
});

describe('the audit', () => {
  test('a drafted call is audited with outcome drafted; an error stays error', async () => {
    assert.equal(auditOutcome(toolOk(RECEIPT), { drafted: true }), 'drafted');
    assert.equal(auditOutcome(toolOk(RECEIPT), {}), 'ok');
    assert.equal(auditOutcome(toolError('unavailable'), { drafted: true }), 'error');
    const known = { check: async () => ({ ok: true, event: { _id: EVENT_ID }, actor: ACTOR }) };
    const t = await startApp({ events: known, handlers: { send_message: async () => ({ result: toolOk(RECEIPT), audit: { verdict: 'allow', ruleId: 'rule:send.carlos-whatsapp', targetChatId: 'chat:fake-family', messageIds: [], drafted: true } }) } });
    try {
      const r = await call(t, { event_id: EVENT_ID, tool_use_id: TOOL_USE_ID, name: 'send_message', input: { chat_id: 'chat:fake-family', text: 'Fake' } });
      assert.deepEqual(r.json, { is_error: false, content: RECEIPT });
      const [entry] = t.docs('ottistools_audit').filter((d) => d.type === 'tool.call');
      assert.deepEqual([entry.outcome, entry.messageIds, 'drafted' in entry], ['drafted', [], false]);
    } finally {
      await t.close();
    }
    const redecided = { at: new Date(NOW), type: 'action.redecided', eventId: EVENT_ID, toolUseId: TOOL_USE_ID, by: 'release', refId: null, answerEventId: null, actor: null, verdict: 'allow', ruleId: null, outcome: 'drafted', error: null, targetChatId: null, messageIds: [] };
    assert.equal(auditRefusal(redecided), null);
    assert.notEqual(auditRefusal({ ...redecided, outcome: 'sent' }), null);
  });
});
