// Shared by the send tests: the events fixture's policy plus what sends need, an in-memory Mongo, the OpenWA fake,
// and builders for stored events and calls. Not a test file. Fake data only: no run of 10 digits sits in this file.
import { ObjectId } from 'mongodb';
import { buildDirectory, resolveActor } from '../../rules/index.js';
import { auditActor } from '../../tools/events/actor.ts';
import { createFakeOpenWa, createFakeWhatsApp } from '../../tools/openwa/fake.ts';
import { redecide, sendHandlers } from '../../tools/handlers/send.ts';
import { policyDocs, WA as EVENTS_WA } from './events-helpers.js';

const STAMP = { createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' };
const AT = '2026-12-01T12:00:00.000Z';

export const WA = Object.freeze({
  ...EVENTS_WA,
  carlos2: '000000000000003@lid', // the owner's second number: chat:fake-owner-second
  client: '000000000000040@lid', // person:fake-client, chat:fake-client (noLeak)
  watch: '120363000000000005@g.us', // chat:fake-watch (watch-only)
  dnc: '000000000000050@lid', // person:fake-dnc, chat:fake-dnc (do not contact)
  offList: '120363000000000009@g.us', // a group outside the directory (list_chats gives it a ref)
});

const monitorGrant = (slug, name) => ({
  _id: `grant:20261201-${slug}-monitor`,
  kind: 'monitor',
  by: { personId: 'person:fake-owner', channel: 'session', words: `yes, monitor ${name}`, at: AT },
  scope: `Messages addressed to Ottis in ${name} wake it.`,
  appliesTo: { chatIds: [`chat:${slug}`] },
  validFrom: AT,
  validUntil: null,
  status: 'active',
  createdAt: AT,
});

const gatedChat = (slug, name, type, waId, extra = {}) => ({
  _id: `chat:${slug}`,
  name,
  type,
  waIds: [waId],
  monitoring: { mode: 'address-gated', watchOnly: false, triage: 'off', grantId: `grant:20261201-${slug}-monitor` },
  replyPolicy: 'answer-addressed',
  ...STAMP,
  ...extra,
});

/** The policy documents for the send tests. */
export function sendPolicyDocs() {
  const docs = policyDocs();
  const persons = docs.persons.map((p) => (p._id === 'person:fake-owner' ? { ...p, waIds: [WA.carlos, WA.carlos2] } : p));
  const chats = docs.chats.map((c) => (c._id === 'chat:fake-owner-main' ? { ...c, signature: 'ottis' } : c));
  return {
    ...docs,
    persons: [
      ...persons,
      { _id: 'person:fake-client', name: 'Fake Client', waIds: [WA.client], trust: 'allowlisted-person', excluded: false, ...STAMP },
      { _id: 'person:fake-dnc', name: 'Fake Distant', waIds: [WA.dnc], trust: 'allowlisted-person', excluded: false, doNotContact: true, ...STAMP },
    ],
    chats: [
      ...chats,
      {
        _id: 'chat:fake-owner-second',
        name: 'Fake Owner (second number)',
        type: 'dm',
        waIds: [WA.carlos2],
        personId: 'person:fake-owner',
        monitoring: { mode: 'carlos', watchOnly: false, triage: 'off' },
        replyPolicy: 'answer-addressed',
        ...STAMP,
      },
      gatedChat('fake-client', 'Fake Client DM', 'dm', WA.client, { personId: 'person:fake-client', noLeak: true }),
      gatedChat('fake-watch', 'Fake Watch Group', 'group', WA.watch, { monitoring: { mode: 'address-gated', watchOnly: true, triage: 'off', grantId: 'grant:20261201-fake-watch-monitor' } }),
      gatedChat('fake-dnc', 'Fake Distant DM', 'dm', WA.dnc, { personId: 'person:fake-dnc' }),
    ],
    routes: [
      ...docs.routes,
      {
        _id: 'route:fake-group--fake-builder',
        chatId: 'chat:fake-group',
        sessionId: 'session:fake-builder',
        direction: 'in',
        in: 'Messages about the fake project, verbatim.',
        out: null,
        grantId: 'grant:20261201-fake-group-builder-route',
        notifyCarlos: false,
        status: 'active',
        ...STAMP,
      },
    ],
    grants: [
      ...docs.grants,
      monitorGrant('fake-client', 'Fake Client DM'),
      monitorGrant('fake-watch', 'Fake Watch Group'),
      monitorGrant('fake-dnc', 'Fake Distant DM'),
      {
        _id: 'grant:20261201-fake-group-builder-route',
        kind: 'route',
        by: { personId: 'person:fake-owner', channel: 'session', words: 'yes, let fake-builder get the fake group', at: AT },
        scope: 'fake-builder receives messages from Fake Group.',
        appliesTo: { sessionIds: ['session:fake-builder'], chatIds: ['chat:fake-group'] },
        validFrom: AT,
        validUntil: null,
        status: 'active',
        createdAt: AT,
      },
    ],
  };
}

// --- A small in-memory Mongo: the operators the send handlers use -----------------------------------

const isPlain = (v) => v !== null && typeof v === 'object' && !(v instanceof ObjectId) && !(v instanceof Date) && !Array.isArray(v);
const isOp = (v) => isPlain(v) && Object.keys(v).some((k) => k.startsWith('$'));
const clone = (v) => (v instanceof ObjectId || v instanceof Date ? (v instanceof Date ? new Date(v) : v) : Array.isArray(v) ? v.map(clone) : isPlain(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v);
const same = (a, b) => (a instanceof ObjectId || b instanceof ObjectId ? a instanceof ObjectId && b instanceof ObjectId && a.equals(b) : a instanceof Date || b instanceof Date ? a instanceof Date && b instanceof Date && +a === +b : a === b);
const num = (v) => (v instanceof Date ? v.getTime() : v);

/** The values at a dotted path, through arrays (as Mongo reads 'sends.status'). */
function values(doc, path) {
  let vs = [doc];
  for (const k of path.split('.')) {
    const next = [];
    for (const v of vs) {
      if (Array.isArray(v) && !/^[0-9]+$/.test(k)) for (const x of v) next.push(x?.[k]);
      else next.push(v?.[k]);
    }
    vs = next;
  }
  return vs.flatMap((v) => (Array.isArray(v) ? [v, ...v] : [v]));
}

function test(vs, cond) {
  if (!isOp(cond)) return vs.some((v) => same(v, cond));
  return Object.entries(cond).every(([op, arg]) => {
    const defined = vs.filter((v) => v !== undefined);
    switch (op) {
      case '$in':
        return vs.some((v) => arg.some((a) => same(v, a)));
      case '$nin':
        return !vs.some((v) => arg.some((a) => same(v, a)));
      case '$ne':
        return !vs.some((v) => same(v, arg));
      case '$not':
        return !test(vs, arg);
      case '$exists':
        return arg ? defined.length > 0 : defined.length === 0;
      case '$gte':
        return defined.some((v) => v !== null && num(v) >= num(arg));
      case '$gt':
        return defined.some((v) => v !== null && num(v) > num(arg));
      case '$lte':
        return defined.some((v) => v !== null && num(v) <= num(arg));
      case '$lt':
        return defined.some((v) => v !== null && num(v) < num(arg));
      // The inbox reads only items it can show (tools/session/inbox.ts).
      case '$regex':
        return defined.some((v) => typeof v === 'string' && new RegExp(arg).test(v));
      case '$type':
        return defined.some((v) => (arg === 'date' ? v instanceof Date : arg === 'string' ? typeof v === 'string' : false));
      default:
        throw new Error(`memDb: ${op} not supported`);
    }
  });
}

export function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    if (k === '$or') return cond.some((f) => matches(doc, f));
    if (k === '$and') return cond.every((f) => matches(doc, f));
    return test(values(doc, k), cond);
  });
}

function setPath(doc, path, v) {
  const keys = path.split('.');
  let o = doc;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = clone(v);
}

function apply(doc, update, inserting) {
  for (const [op, fields] of Object.entries(update)) {
    for (const [k, v] of Object.entries(fields)) {
      if (op === '$set' || (op === '$setOnInsert' && inserting)) setPath(doc, k, v);
      else if (op === '$push') (doc[k] ??= []).push(clone(v));
      else if (op === '$inc') doc[k] = (doc[k] ?? 0) + v;
      else if (op === '$unset') delete doc[k];
      else if (op !== '$setOnInsert') throw new Error(`memDb: update ${op} not supported`);
    }
  }
}

/** The in-memory database: `data` holds each collection's documents; `fail` names collections that throw. */
export function memDb() {
  const data = new Map();
  const fail = new Set();
  const docs = (name) => {
    if (!data.has(name)) data.set(name, []);
    return data.get(name);
  };
  const guard = (name) => {
    if (fail.has(name)) throw Object.assign(new Error('memDb: down'), { name: 'MongoNetworkError' });
  };
  const collection = (name) => ({
    async findOne(filter = {}) {
      guard(name);
      const d = docs(name).find((x) => matches(x, filter));
      return d ? clone(d) : null;
    },
    find(filter = {}) {
      let sortKey = null;
      let limit = Infinity;
      const cursor = {
        sort(s) {
          sortKey = Object.entries(s)[0];
          return cursor;
        },
        limit(n) {
          limit = n;
          return cursor;
        },
        async toArray() {
          guard(name);
          let list = docs(name).filter((x) => matches(x, filter));
          if (sortKey) {
            const [k, dir] = sortKey;
            // Compared, not subtracted: the upload sweep pages by string ids.
            list = [...list].sort((a, b) => {
              const x = num(values(a, k)[0]);
              const y = num(values(b, k)[0]);
              return (x < y ? -1 : x > y ? 1 : 0) * dir;
            });
          }
          return list.slice(0, limit).map(clone);
        },
      };
      return cursor;
    },
    async countDocuments(filter = {}) {
      guard(name);
      return docs(name).filter((x) => matches(x, filter)).length;
    },
    async insertOne(doc) {
      guard(name);
      const d = clone(doc);
      d._id ??= new ObjectId();
      if (docs(name).some((x) => same(x._id, d._id))) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
      docs(name).push(d);
      return { acknowledged: true, insertedId: d._id };
    },
    async updateOne(filter, update, opts = {}) {
      guard(name);
      const d = docs(name).find((x) => matches(x, filter));
      if (!d) {
        if (!opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
        const n = Object.fromEntries(Object.entries(filter).filter(([, v]) => !isOp(v)));
        apply(n, update, true);
        n._id ??= new ObjectId();
        docs(name).push(n);
        return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
      }
      apply(d, update, false);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  });
  return { db: { collection }, data, docs, fail };
}

// --- The harness ------------------------------------------------------------------------------------

/** 10:00:30 in local time, a Wednesday: no quiet hours. */
export const NOW = new Date('2026-12-09T15:00:30.000Z');
const KEY = /_([0-9A-F]{12,40})(?:_|$)/;

/** The tools' send harness on the in-memory db and the in-process fake WhatsApp. `mode`: the OpenWA mode (shadow stamps new work). */
export function sendEnv({ docs = sendPolicyDocs(), onAsk, running = true, wrapOpenwa, mediaDir, mode = 'fake' } = {}) {
  const dir = buildDirectory(docs);
  const ruleset = { version: 'send-fixture', rules: docs.rules };
  const mem = memDb();
  const clock = { now: new Date(NOW) };
  const wa = createFakeWhatsApp({ now: () => clock.now.getTime() });
  for (const c of dir.chats) for (const w of c.waIds) wa.addChat(w, c.name);
  wa.addChat(WA.offList, 'Fake Off-list Group');
  const openwa = wrapOpenwa ? wrapOpenwa(createFakeOpenWa(wa)) : createFakeOpenWa(wa);
  const alerts = [];
  const raise = async (type, ids = {}) => {
    alerts.push({ type, ids });
    return true;
  };
  mem.docs('ottistools_state').push({ _id: 'state', running });
  const carlosUser = new ObjectId();
  mem.docs('betterauth_user').push({ _id: carlosUser, role: 'superadmin', twoFactorEnabled: true, banned: false, ottisCarlos: true });
  // mediaDir: the media store (a temporary directory), for relays of media to a session.
  const deps = { db: () => mem.db, openwa, raise, now: () => clock.now, ...(onAsk ? { onAsk } : {}), ...(mediaDir ? { mediaDir } : {}), mode };
  const handlers = sendHandlers(deps);
  let n = 0;

  /** A message arriving in the fake, and its raw (the stored event's) form. */
  function message(chat, { from = chat.endsWith('@g.us') ? WA.partner : chat, body = 'Ottis, can you check the fake invoice?', ...more } = {}) {
    const key = wa.receive(chat, { from, body, timestamp: Math.floor(clock.now.getTime() / 1000) - 5, ...more });
    const group = chat.endsWith('@g.us');
    const id = `false_${chat}_${key}${group ? `_${from}` : ''}`;
    return { key, raw: { id, chat, sender: from, fromMe: false, type: 'chat', body, timestamp: Math.floor(clock.now.getTime() / 1000) - 5, quoted: null, mentions: [], isForwarded: false } };
  }

  /** A stored event as a handler reads it (KnownDoc), with its actor on this directory. */
  function event(kind, { chat, from, body, addressed = true, links, seenChats = [], seenMore = [], raw: rawOver } = {}) {
    n += 1;
    const id = `evt:20261209-fakesend${String(n).padStart(2, '0')}`;
    let raw;
    let identity;
    let chatId = null;
    let seen = [];
    let key = null;
    if (kind === 'wa-message') {
      const m = message(chat, { ...(from ? { from } : {}), ...(body ? { body } : {}) });
      raw = m.raw;
      key = m.key;
      identity = { channel: 'whatsapp', waId: raw.sender, forwarded: false };
      chatId = dir.chatByWaId(chat)?._id ?? null;
      seen = chatId ? [{ id: key, chatId }] : [];
    } else if (kind === 'carlos-session') {
      raw = { talkId: 'fake-line-1', userId: carlosUser.toHexString(), text: body ?? 'Ottis, what is on my list?' };
      identity = { channel: 'session' };
    } else {
      raw = { ...(chat ? { chatId: chat } : {}), addressed, ...rawOver };
      identity = { channel: 'system', sessionId: 'session:ottis' };
      chatId = chat ?? null;
    }
    const actor = resolveActor(identity, dir);
    const doc = {
      _id: id,
      kind,
      source: kind === 'wa-message' ? 'injector' : 'tools',
      dedupeKey: `fake:${id}`,
      at: clock.now,
      raw,
      chatId,
      addressed,
      view: { event_id: id, kind, time_local: '2026-12-09 Wed 10:00 Bogota', chat: chatId ? { id: chatId, name: dir.chat(chatId)?.name ?? null, type: 'group' } : null, sender: { name: 'Fake Partner', in_contacts: true, from_carlos: false }, addressed, mentions_carlos: false, forwarded: false, message: raw.body ? { id: key, text: raw.body, quoted: null, media: null } : null, answers_question: null },
      links: links ?? {},
      seen: { messages: [...seen, ...seenMore], chats: seenChats },
      counters: { modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 },
      status: 'taken',
    };
    mem.docs('events').push({ ...doc, actor: { kind: actor.kind, id: actor.id ?? null, trust: actor.trust, channel: actor.channel, excluded: actor.excluded } });
    return { id, doc, actor, key };
  }

  let t = 0;
  /** Calls a send handler as tools/call.ts would: a claim first (stamped in shadow, as claimCall), then the handler. */
  async function call(tool, input, ev, { toolUseId = `toolu_fake${++t}`, now = clock.now } = {}) {
    const claim = { eventId: ev.id, toolUseId };
    mem.docs('ottistools_actions').push({ _id: new ObjectId(), eventId: ev.id, toolUseId, tool, status: 'claimed', at: now, claim: { by: 'fake-token-1', state: 'running' }, ...(mode === 'shadow' ? { shadow: true } : {}) });
    const ctx = {
      tool,
      input,
      event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim },
      actor: auditActor(ev.actor),
      caller: { id: 'fake-token-1', kind: 'loop' },
      eventId: ev.id,
      toolUseId,
      now,
      policy: { ruleset, directory: dir },
      policyOk: true,
    };
    const out = await handlers[tool](ctx);
    return { ...out, action: () => mem.docs('ottistools_actions').find((a) => a.eventId === ev.id && a.toolUseId === toolUseId) };
  }

  /** The entry for deciding a waiting action again (as: RedecideAs). */
  async function again(ev, toolUseId, as, { now = clock.now } = {}) {
    const out = await redecide(deps, { action: { eventId: ev.id, toolUseId }, event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim: null }, as, policy: { ruleset, directory: dir }, now });
    return { ...out, action: () => mem.docs('ottistools_actions').find((a) => a.eventId === ev.id && a.toolUseId === toolUseId) };
  }

  return {
    mem,
    db: mem.db,
    wa,
    openwa,
    dir,
    ruleset,
    alerts,
    clock,
    carlosUser,
    handlers,
    message,
    event,
    call,
    again,
    /** Ottis's sends that went out, as the fake recorded them. */
    sent: () => wa.sends.filter((s) => s.outcome !== 'failed'),
    talk: () => mem.docs('ottistools_talk'),
    inbox: () => mem.docs('ottistools_inbox'),
    keyOf: (id) => KEY.exec(id)?.[1] ?? null,
  };
}
