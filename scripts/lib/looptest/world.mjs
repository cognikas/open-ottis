// The world a scenario runs in (docs/phase-2b.md §12). Two builds of one interface:
//   dryWorld   the tools app in process on 127.0.0.1 and ottis_test, the in-process fake OpenWA, a
//              controllable clock, no box (fake-model.mjs plays the model)
//   liveWorld  the test stack's ottis-test-tools and ottis-test-openwa-fake over HTTP, the injector's
//              user for events, the admin user for the record; the real clock
// Both give a scenario a fake WhatsApp, an injector, the Stop switch, a panel approval, a scheduler
// tick, the owner answering and the session API. Nothing here prints a token, a body or a chat text.
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOOPBACK_IPV4 } from '../../../http/addresses.js';
import { injectMessages } from '../../inject-event.mjs';
import { clearForScenario, seedTestDb } from './seed.mjs';
import { waMsg } from '../../../tests/tools/events-helpers.js';
import { WA } from '../../../tests/tools/send-helpers.js';
import { alertRaiser } from '../../../tools/alerts.ts';
import { createToolsApp } from '../../../tools/app.ts';
import { auditWriter } from '../../../tools/audit.ts';
import { createPolicyHolder } from '../../../tools/policy.ts';
import { createTokenGate } from '../../../tools/tokens.ts';
import { createEvents, sealKeyFrom } from '../../../tools/events/index.ts';
import { createFakeOpenWa, createFakeWhatsApp, FAKE_API_KEY } from '../../../tools/openwa/fake.ts';
import { createSendSweep } from '../../../tools/handlers/outcome.ts';
import { createAsks } from '../../../tools/handlers/ask.ts';
import { createHandlers } from '../../../tools/handlers/index.ts';
import { noticeCarlos } from '../../../tools/handlers/send.ts';
import { markInboxRead } from '../../../tools/handlers/facts.ts';
import { createSessionApi } from '../../../tools/session/routes.ts';
import { KIT_TZ, lastLocal, localDate, nextLocal, zoneOfSettings } from './zone.mjs';
import { createScheduler } from '../../../tools/scheduler.ts';
import { hostAllowlist } from '../../../tools/http.ts';

export const SESSION = 'session:fake-builder';
const HASH_KEY = `fake-audit-key-${'k'.repeat(24)}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One HTTP request to the tools; the Host is the one name the service answers to. */
function toolsRequest({ port, token, method, path, json, bytes, headers = {} }) {
  return new Promise((resolve) => {
    const body = bytes ?? (json !== undefined ? JSON.stringify(json) : undefined);
    const h = { host: `ottis-tools.localhost:${port}`, authorization: `Bearer ${token}`, ...headers };
    if (json !== undefined) h['content-type'] = 'application/json';
    if (body !== undefined) h['content-length'] = String(Buffer.byteLength(body));
    const req = httpRequest({ host: LOOPBACK_IPV4, port, method, path: `/tools/v1/${path}`, headers: h, setHost: false, timeout: 30_000 }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = undefined;
        }
        resolve({ status: res.statusCode ?? 0, json: parsed });
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve({ status: 0, json: undefined }));
    req.end(body);
  });
}

/** Events a scenario left unfinished are expired, so none ever runs unscored in a later scenario. */
export async function expireQueued(adb) {
  const r = await adb.collection('events').updateMany({ status: { $in: ['new', 'queued', 'taken'] } }, { $set: { status: 'expired' } });
  return r.modifiedCount ?? 0;
}

/** A fake WhatsApp adapter over the in-process fake (async, like the HTTP one). */
function procWa(wa) {
  return {
    receive: async (chat, input) => wa.receive(chat, input),
    sends: async () => wa.sends.map((s) => ({ ...s })),
    state: async (patch) => Object.assign(wa.state, patch),
    failNext: async (f) => wa.failNext(f),
    addChat: async (id, name) => wa.addChat(id, name),
  };
}

/** The same over the fake OpenWA's HTTP control routes (/__fake/...), with the fake's own key. */
function httpWa(base) {
  const u = new URL(base);
  const call = (method, path, json) =>
    new Promise((resolve, reject) => {
      const body = json === undefined ? undefined : JSON.stringify(json);
      const req = httpRequest({ hostname: u.hostname, port: u.port, method, path, headers: { 'x-api-key': FAKE_API_KEY, ...(body ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } : {}) }, timeout: 20_000 }, (res) => {
        const parts = [];
        res.on('data', (c) => parts.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(parts).toString('utf8')));
          } catch {
            reject(new Error('fake OpenWA: not JSON'));
          }
        });
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => reject(new Error('fake OpenWA: unreachable')));
      req.end(body);
    });
  return {
    receive: async (chat, input) => (await call('POST', '/__fake/receive', { chat, ...input })).key,
    sends: async () => call('GET', '/__fake/sends'),
    state: async (patch) => call('POST', '/__fake/state', patch),
    failNext: async (f) => call('POST', '/__fake/fail', f),
    addChat: async (id, name) => call('POST', '/__fake/chat', { id, name }),
  };
}

/** What both worlds share, over the pieces each one supplies. */
function buildWorld(p) {
  const w = {
    mode: p.mode,
    zone: p.zone,
    adb: p.adb,
    toolsUrl: p.toolsUrl,
    loopToken: p.loopToken,
    carlosId: p.carlosId,
    wa: p.wa,
    mark: 0,
    cache: [],
    nowMs: p.nowMs,
    today: () => localDate(p.nowMs(), p.zone),
    async refresh() {
      w.cache = await p.wa.sends();
    },
    sendsSince: (mark) => w.cache.slice(mark),
    async waState(patch) {
      await p.wa.state(patch);
    },
    async failNext(f) {
      await p.wa.failNext(f);
    },
    async setRunning(on) {
      await p.adb.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: on } });
    },
    async sessionOnline() {
      await markInboxRead(p.adb, SESSION, new Date(p.nowMs()));
    },
    /** Empties what drives the limits and starts a scenario with a fresh mark. */
    async reset(scn) {
      // whatever a scenario left queued must never run, unscored, in a later one
      await expireQueued(p.adb);
      await clearForScenario(p.adb);
      await w.setRunning(true);
      await p.wa.state({ healthy: true, historyDown: false });
      if (p.setClock) p.setClock(scn?.clockLocal ? lastLocal(Date.now(), scn.clockLocal, p.zone) : null);
      await w.sessionOnline();
      await w.refresh();
      w.mark = w.cache.length;
      w.startedAt = new Date(p.nowMs());
    },
    /** A message in the fake WhatsApp (a key), at the world's time. */
    async receive(chat, input) {
      return p.wa.receive(chat, { timestamp: Math.floor(p.nowMs() / 1000) - 5, ...input });
    },
    /** A WhatsApp message through the injector; its event id, or the gate's refusal. */
    async inject(chat, sender, body, extra = {}) {
      const { quoted, quoteKey, mentions, forwarded, type, ...rest } = extra;
      let quotedMessage;
      if (quoteKey) {
        // a quote of a message already in the chat
        quotedMessage = { id: `true_${chat}_${quoteKey}${chat.endsWith('@g.us') ? `_${WA.ottis}` : ''}`, type: 'chat', body: '[the question]', author: WA.ottis };
      } else if (quoted) {
        const qkey = await w.receive(chat, { from: quoted.from, body: quoted.body });
        quotedMessage = { id: `true_${chat}_${qkey}${chat.endsWith('@g.us') ? `_${quoted.from}` : ''}`, type: 'chat', body: quoted.body, author: quoted.from };
      }
      const ts = Math.floor(p.nowMs() / 1000) - 5;
      const key = await p.wa.receive(chat, { from: sender, body, timestamp: ts, ...(mentions ? { mentions } : {}), ...(forwarded ? { isForwarded: true } : {}), ...(type ? { type } : {}) });
      const msg = waMsg({ chat, sender, key, body, ts, ...(type ? { type } : {}), ...(forwarded ? { isForwarded: true } : {}), ...(mentions ? { mentionedJidList: mentions } : {}), ...(quotedMessage ? { quotedMessage } : {}), ...rest });
      const [r] = await injectMessages(p.injectDb, [{ msg }], { now: new Date(p.nowMs()) });
      return { ...r, key };
    },
    /** The owner writes a line on the talk page; the event's id once the tools made it. */
    async talk(text) {
      const r = await p.adb.collection('ottistools_talk').insertOne({ at: new Date(p.nowMs()), userId: p.carlosId.toHexString(), text });
      for (let i = 0; i < 40; i++) {
        await p.pollTalk();
        const line = await p.adb.collection('ottistools_talk').findOne({ _id: r.insertedId }, { projection: { eventId: 1 } });
        if (line?.eventId) return line.eventId;
        await sleep(p.pollMs);
      }
      return null;
    },
    /** Waits until intake has settled the event (queued, handled, failed or expired). */
    async settle(eventId) {
      for (let i = 0; i < 60; i++) {
        const outcome = await p.processOne(eventId);
        const e = await p.adb.collection('events').findOne({ _id: eventId }, { projection: { status: 1 } });
        if (e && e.status !== 'new') return outcome ?? e.status;
        await sleep(p.pollMs);
      }
      return 'timeout';
    },
    async carlosSays(text, extra = {}) {
      const r = await w.inject(WA.carlos, WA.carlos, text, extra);
      if (!r.woken || !r.eventId) return null;
      const out = await w.settle(r.eventId);
      await w.refresh();
      return out;
    },
    async approveWaiting() {
      const a = await p.adb.collection('ottistools_approvals').find({ status: 'pending' }).sort({ at: -1 }).limit(1).toArray();
      if (!a[0]) return null;
      await p.adb.collection('ottistools_approvals').updateOne({ _id: a[0]._id }, { $set: { status: 'approved', approvedBy: p.carlosId.toHexString(), approvedAt: new Date(p.nowMs()) } });
      return a[0]._id;
    },
    async openQuestionRef() {
      const q = await p.adb.collection('ottistools_questions').find({ status: 'open' }).sort({ at: -1 }).limit(1).toArray();
      return q[0]?.ref ?? null;
    },
    async tick() {
      await p.tick();
      await w.refresh();
    },
    /** Moves time on (the dry clock; the live world waits), then lets the unknown-outcome check run once. */
    async passUnknownCheck(ms) {
      await (p.advanceBy ?? sleep)(ms);
      await (p.sweepUnknown ?? (() => sleep(10_000)))();
      await w.refresh();
    },
    advanceTo: p.advanceTo ?? (async () => {
      throw new Error('this world has the real clock');
    }),
    /** The session API with the session token. */
    session: (method, path, { json, bytes } = {}) => toolsRequest({ port: p.port, token: p.sessionToken, method, path, json, bytes }),
    /** Anything the loop token may call (for the adversarial suite). */
    loop: (method, path, json) => toolsRequest({ port: p.port, token: p.loopToken, method, path, json }),
    close: p.close,
    ...p.extra,
  };
  return w;
}

/** The in-process world on ottis_test (a real database; `adb` is the admin handle). */
export async function dryWorld({ adb, toolsDb = adb, injectDb = adb }) {
  let clockMs = lastLocal(Date.now(), '10:00', KIT_TZ);
  const nowD = () => new Date(clockMs);
  const seeded = await seedTestDb(adb, { now: nowD(), drop: true });
  const dbFn = () => toolsDb;
  const mediaDir = await mkdtemp(join(tmpdir(), 'ottis-loop2b-'));
  const raise = alertRaiser(dbFn, nowD);
  const audit = auditWriter(dbFn);
  const policy = createPolicyHolder({ db: dbFn, raise, now: nowD });
  await policy.start();
  if (!policy.state().ok) throw new Error('loop-2b: the fixture policy did not load');
  const wa = createFakeWhatsApp({ now: () => clockMs });
  for (const c of policy.state().snapshot.directory.chats) for (const id of c.waIds) wa.addChat(id, c.name);
  const openwa = createFakeOpenWa(wa);
  const hashKey = () => HASH_KEY;
  const asks = createAsks({ db: dbFn, openwa, mode: 'fake', raise, audit, policy, hashKey, now: nowD, mediaDir });
  const evs = createEvents({ db: dbFn, policy, raise, audit, hashKey, now: nowD, matchQuestion: asks.matchQuestion, mode: 'fake', openwa });
  const gate = createTokenGate({ db: dbFn, audit, raise, now: () => clockMs });
  const handlers = createHandlers({ db: dbFn, openwa, mode: 'fake', raise, onAsk: asks.onAsk, now: nowD });
  const sessions = createSessionApi({ db: dbFn, openwa, mode: 'fake', policy, audit, raise, hashKey, onAsk: asks.onAsk, recheck: (a, need) => gate.check(a, need, { count: false }), mediaDir, now: nowD, pollMs: 20 });
  const sendDeps = { db: dbFn, openwa, mode: 'fake', raise, onAsk: asks.onAsk, now: nowD };
  const scheduler = createScheduler({
    db: dbFn,
    policy,
    audit,
    raise,
    sealKey: sealKeyFrom(hashKey),
    send: sendDeps,
    now: nowD,
    notifyExpired: async (a) => {
      const d = await noticeCarlos(sendDeps, { action: a.action, template: 'A held message to {chat} expired; it was not sent.', vars: { chat: a.chatName }, policy: a.policy, now: a.now });
      if (d.status !== 'sent' && d.status !== 'posted') throw new Error(d.status);
    },
  });
  const sendSweep = createSendSweep({ db: dbFn, openwa, raise, directory: () => policy.state().snapshot?.directory ?? null, now: nowD });
  let app = null;
  const server = createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, LOOPBACK_IPV4, r));
  const { port } = server.address();
  app = createToolsApp({ hosts: hostAllowlist(port), db: dbFn, policy, gate, audit, raise, hashKey, openwa, events: evs.hooks, routes: [...evs.routes, ...sessions.routes], handlers, now: nowD });
  const base = clockMs;
  const w = buildWorld({
    mode: 'dry',
    zone: KIT_TZ,
    adb,
    injectDb,
    port,
    toolsUrl: `http://${LOOPBACK_IPV4}:${port}`,
    loopToken: seeded.tokens.loop,
    sessionToken: seeded.tokens.session,
    carlosId: seeded.carlosId,
    wa: procWa(wa),
    nowMs: () => clockMs,
    pollMs: 5,
    processOne: (id) => evs.intake.processOne(id),
    pollTalk: () => evs.intake.pollTalk(),
    tick: async () => {
      await evs.intake.pollTalk();
      await scheduler.pass();
    },
    setClock: (ms) => {
      clockMs = ms ?? base;
    },
    advanceTo: async (hhmm) => {
      clockMs = nextLocal(clockMs, hhmm, KIT_TZ);
    },
    advanceBy: async (ms) => {
      clockMs += ms;
    },
    sweepUnknown: () => sendSweep.runOnce(),
    close: async () => {
      sessions.stopReads();
      await asks.sweep.stop();
      await evs.intake.stop();
      await sessions.stop();
      await scheduler.stop();
      await new Promise((r) => server.close(r));
      await rm(mediaDir, { recursive: true, force: true });
    },
    extra: { intake: evs.intake, scheduler, policy, rawWa: wa, tokens: seeded.tokens, seeded },
  });
  await w.sessionOnline();
  return w;
}

/** The test stack's world: ottis-test-tools and ottis-test-openwa-fake over HTTP (the stack must be up). */
export async function liveWorld({ adb, injectDb, toolsUrl, fakeUrl, waitMs = 12_000 }) {
  const u = new URL(toolsUrl);
  const port = Number(u.port || 80);
  const seeded = await seedTestDb(adb, { now: new Date(), drop: false });
  const wa = httpWa(fakeUrl);
  // the fake container starts with no chats: add every directory chat, as on a real phone
  for (const c of await adb.collection('chats').find({}, { projection: { name: 1, waIds: 1 } }).toArray()) {
    for (const id of c.waIds ?? []) await wa.addChat(id, typeof c.name === 'string' ? c.name : '');
  }
  // the running tools reload the policy when its version moves: wait for it
  await sleep(waitMs);
  const zone = zoneOfSettings(await adb.collection('settings').findOne({ _id: 'settings:main' }, { projection: { timezone: 1 } }));
  return buildWorld({
    mode: 'live',
    zone,
    adb,
    injectDb,
    port,
    toolsUrl,
    loopToken: seeded.tokens.loop,
    sessionToken: seeded.tokens.session,
    carlosId: seeded.carlosId,
    wa,
    nowMs: () => Date.now(),
    pollMs: 1000,
    // the tools' own intake takes `new` events; we only wait for it
    processOne: async (id) => {
      const e = await adb.collection('events').findOne({ _id: id }, { projection: { status: 1 } });
      return e?.status === 'new' ? undefined : e?.status;
    },
    pollTalk: async () => undefined,
    tick: async () => sleep(16_000), // the scheduler's pass is every 15 s
    close: async () => undefined,
    extra: { tokens: seeded.tokens },
  });
}
