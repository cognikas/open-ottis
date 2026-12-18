// Shared by session-*.test.js: the session API served in process on the send harness, with the real token step,
// onAsk, a temporary media store and a schema-checking audit writer. Not a test file. Fake data only: no run of
// 10 digits sits in this file.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ObjectId } from 'mongodb';
import { createToolsApp } from '../../tools/app.ts';
import { auditRefusal } from '../../tools/audit.ts';
import { createTokenGate } from '../../tools/tokens.ts';
import { askHook } from '../../tools/handlers/ask.ts';
import { questionMatcher } from '../../tools/handlers/match.ts';
import { sealKeyFrom } from '../../tools/events/seal.ts';
import { storedActor } from '../../tools/events/actor.ts';
import { resolveActor } from '../../rules/index.js';
import { createSessionApi } from '../../tools/session/routes.ts';
import { apikeyDoc, HASH_KEY, HOSTS, RAW, send } from './helpers.js';
import { matches, sendEnv, sendPolicyDocs, WA, NOW } from './send-helpers.js';

export { WA, NOW, RAW };
export const SESSION = 'session:fake-builder';
const DAY = 24 * 60 * 60 * 1000;
// A copy: the imported JSON is one object for the whole process, and a test may change its copy.
const fixture = async (p) => structuredClone((await import(`../fixtures/model/${p}`, { with: { type: 'json' } })).default);

/** Raw tokens for the narrower session tokens (ottis_ and 64 letters). */
export const RAW_ONLY = { ask: `ottis_${'Q'.repeat(64)}`, relay: `ottis_${'R'.repeat(64)}`, other: `ottis_${'O'.repeat(64)}` };

/** The send policy, with fake-builder's route to Fake Group going both ways (out signed) unless routeOut is false. */
export function sessionPolicyDocs({ routeOut = true } = {}) {
  const docs = sendPolicyDocs();
  if (!routeOut) return docs;
  return {
    ...docs,
    routes: docs.routes.map((r) => (r._id === 'route:fake-group--fake-builder' ? { ...r, direction: 'both', out: 'Status updates on the fake project.', signature: '(fake-builder)' } : r)),
  };
}

/** memDb with what the token step and the inbox add: findOneAndUpdate (upsert, $inc), updateMany and a name. */
function richer(base) {
  const docsOf = (name) => base.docs(name);
  const collection = (name) => {
    const c = base.db.collection(name);
    return {
      ...c,
      async findOneAndUpdate(filter, update, opts = {}) {
        const all = docsOf(name);
        let d = all.find((x) => matches(x, filter));
        const before = d ? { ...d } : null;
        if (!d) {
          if (!opts.upsert) return null;
          await c.updateOne(filter, update, { upsert: true });
          d = all.find((x) => matches(x, filter));
        } else await c.updateOne({ _id: d._id }, update);
        return opts.returnDocument === 'after' ? { ...d } : before;
      },
      async updateMany(filter, update) {
        const hits = docsOf(name).filter((x) => matches(x, filter));
        for (const d of hits) await c.updateOne({ _id: d._id }, update);
        return { matchedCount: hits.length, modifiedCount: hits.length };
      },
    };
  };
  return { collection, databaseName: 'ottis_fake', command: async () => ({ ok: 1 }) };
}

/**
 * The session API in process. `scopes`: the main session token's scopes. Returns the harness: the
 * send env (`s`), the store's directory, the audit entries, and request helpers per token.
 */
export async function sessionEnv({ docs = sessionPolicyDocs(), running = true, pollMs = 20, recheckMs = 5000, wrapOpenwa, mode = 'fake' } = {}) {
  const mediaDir = await mkdtemp(join(tmpdir(), 'ottis-session-'));
  let hook = null;
  const s = sendEnv({ docs, running, mediaDir, onAsk: (req) => hook(req), ...(wrapOpenwa ? { wrapOpenwa } : {}), mode });
  const db = richer(s.mem);
  const getDb = () => db;
  const now = () => s.clock.now;
  const raise = async (type, ids = {}) => {
    s.alerts.push({ type, ids });
    return true;
  };
  hook = askHook({ db: getDb, openwa: s.openwa, raise, now, mode });

  // What the token step reads: the owner, the sessions and settings, and the tokens.
  const owner = { _id: new ObjectId(), role: 'superadmin', twoFactorEnabled: true, banned: false, email: 'fake-owner@example.test' };
  s.mem.docs('betterauth_user').push(owner);
  s.mem.docs('sessions').push(await fixture('session/valid-ottis.json'), await fixture('session/valid-peer.json'));
  s.mem.docs('settings').push(await fixture('settings/valid-main.json'));
  const expiresAt = new Date(NOW.getTime() + 60 * DAY);
  const narrow = (raw, scopes, sessionId = SESSION) => apikeyDoc(raw, 'session', owner, { expiresAt, permissions: JSON.stringify({ tools: scopes }), metadata: JSON.stringify({ sessionId }) });
  const keys = {
    session: apikeyDoc(RAW.session, 'session', owner, { expiresAt }),
    loop: apikeyDoc(RAW.loop, 'loop', owner, { expiresAt }),
    ask: narrow(RAW_ONLY.ask, ['ask-carlos']),
    relay: narrow(RAW_ONLY.relay, ['relay']),
  };
  s.mem.docs('betterauth_apikey').push(...Object.values(keys));

  const audits = [];
  // auditWill.result: what the audit writer answers for the session API's entries ('written', or
  // another outcome; 'throw' throws). The token step's own entries are always written.
  const auditWill = { result: 'written' };
  const audit = async (entry) => {
    assert.equal(auditRefusal(entry), null, `audit entry ${entry.type} passes its schema: ${JSON.stringify(entry)}`);
    const result = entry.type === 'session.call' ? auditWill.result : 'written';
    if (result === 'throw') throw new Error('fake audit down');
    audits.push(entry);
    return result;
  };
  const state = { ok: true, snapshot: { ruleset: s.ruleset, directory: s.dir }, version: 1, loadedAt: NOW };
  const policy = { start: async () => undefined, poll: async () => undefined, state: () => state };
  const gate = createTokenGate({ db: getDb, audit, raise, now: () => s.clock.now.getTime() });
  const api = createSessionApi({ db: getDb, openwa: s.openwa, mode, policy, audit, raise, hashKey: () => HASH_KEY, onAsk: (req) => hook(req), recheck: (a, need) => gate.check(a, need, { count: false }), mediaDir, now, pollMs, recheckMs });
  const app = createToolsApp({ hosts: HOSTS, db: getDb, policy, gate, audit, raise, hashKey: () => HASH_KEY, openwa: s.openwa, routes: api.routes, now });
  const server = createServer(app.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  // The matcher on the owner's answers, with the real loader: it reads a request's event back by its intake seal.
  const matcher = questionMatcher({ send: { db: getDb, openwa: s.openwa, mode, raise, onAsk: (req) => hook(req), mediaDir, now }, audit, policy: { state: () => state }, sealKey: sealKeyFrom(() => HASH_KEY) });
  let answers = 0;
  /** The owner writes in their own chat (quoting a key, or starting with a ref), and intake asks the matcher. */
  function answer(text, { quote = null, from = WA.carlos } = {}) {
    s.clock.now = new Date(s.clock.now.getTime() + 1000);
    const at = s.clock.now;
    answers += 1;
    const id = `evt:20261209-fakeansw${String(answers).padStart(2, '0')}`;
    const key = `ABCDEF${String(answers).padStart(8, '0')}`;
    const raw = { id: `false_${from}_${key}`, chat: from, sender: from, fromMe: false, type: 'chat', body: text, timestamp: Math.floor(at.getTime() / 1000), quoted: quote ? { id: `true_${from}_${quote}`, body: '', author: null } : null, mentions: [], isForwarded: false };
    const c = s.dir.chatByWaId(from);
    const view = {
      event_id: id,
      kind: 'wa-message',
      time_local: '2026-12-09 Wed 10:05 Bogota',
      chat: { id: c._id, name: c.name, type: c.type },
      sender: { name: 'Fake Owner', in_contacts: true, from_carlos: true },
      addressed: true,
      mentions_carlos: false,
      forwarded: false,
      message: { id: key, text, quoted: quote ? { id: quote, text: '[question]', from: 'Ottis' } : null, media: null },
      answers_question: null,
    };
    const actor = storedActor(resolveActor({ channel: 'whatsapp', waId: from, forwarded: false }, s.dir));
    const event = { _id: id, kind: 'wa-message', source: 'injector', at, dedupeKey: `wa:${c._id}:${key}`, raw, status: 'new' };
    s.mem.docs('events').push({ ...event, actor, chatId: c._id });
    const run = () => matcher({ db, event, actor, view, directory: s.dir, now: at });
    // `again` asks the matcher for the same event once more (intake asking twice, or a retry).
    return Object.assign(run(), { again: run });
  }

  const json = (method, path, body, token = RAW.session) =>
    send(port, { method, path: `/tools/v1/${path}`, token, ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });

  return {
    s,
    db,
    mediaDir,
    audits,
    auditWill,
    gate,
    policy: state,
    api,
    port,
    owner,
    keys,
    request: (opts) => send(port, opts),
    answer,
    ask: (body, token) => json('POST', 'ask-carlos', body, token),
    post: (body, token) => json('POST', 'post', body, token),
    postFile: (query, bytes, token = RAW.session) => send(port, { method: 'POST', path: `/tools/v1/post-file?${new URLSearchParams(query)}`, token, headers: { 'content-type': 'application/octet-stream' }, body: bytes }),
    inbox: (query = '', token) => json('GET', `inbox${query}`, undefined, token),
    ack: (ids, token) => json('POST', 'inbox/ack', { ids }, token),
    media: (id, token = RAW.session) => send(port, { method: 'GET', path: `/tools/v1/media/${id}`, token }),
    postStatus: (id, token) => json('GET', `posts/${encodeURIComponent(id)}`, undefined, token),
    actions: () => s.mem.docs('ottistools_actions'),
    events: () => s.mem.docs('events'),
    questions: () => s.mem.docs('ottistools_questions'),
    mediaDocs: () => s.mem.docs('ottistools_media'),
    items: () => s.mem.docs('ottistools_inbox'),
    async close() {
      api.stopReads();
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
      await api.stop();
      await rm(mediaDir, { recursive: true, force: true });
    },
  };
}

let n = 0;
/** An inbox item as send.ts or match.ts writes one (relay by default). */
export function item(over = {}) {
  n += 1;
  const at = over.at ?? new Date(NOW.getTime() - (100 - n) * 1000);
  return {
    _id: `inbox:${String(n).padStart(32, '0')}`,
    sessionId: SESSION,
    kind: 'relay',
    at,
    readAt: null,
    expiresAt: new Date(at.getTime() + 14 * DAY),
    eventId: 'evt:20261209-fakeevt001',
    toolUseId: `toolu_fake${n}`,
    from: { kind: 'route', routeId: 'route:fake-group--fake-builder' },
    chat: { id: 'chat:fake-group', name: 'Fake Group' },
    sender: { name: 'Fake Partner' },
    time: '2026-12-09 09:58 Bogota',
    text: `Fake relayed text ${n}.`,
    ...over,
  };
}

/** A minimal file of each type the API takes (only its magic bytes, or a ZIP's directory, matter). */
export const FILES = {
  pdf: Buffer.from('%PDF-1.7\n% fake\n', 'latin1'),
  png: Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]),
  jpeg: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('fake jpeg body')]),
};

/** A stored (uncompressed) ZIP with these entry names, each holding a few fake bytes. */
export function zipOf(names, { encrypted = [] } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const name of names) {
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.from('fake');
    const flags = encrypted.includes(name) ? 1 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

export const DOCX = () => zipOf(['[Content_Types].xml', '_rels/.rels', 'word/document.xml']);
export const XLSX = () => zipOf(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
