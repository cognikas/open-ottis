// Test helpers for the tools service (offline): an in-memory stand-in for the few Mongo calls it makes, fake
// tokens and their documents, and an in-process server on 127.0.0.1, port 0. Fake data only: tokens are built at
// run time (the privacy guard scans this file).
import { createServer, request as httpRequest } from 'node:http';
import { readFileSync } from 'node:fs';
import { ObjectId } from 'mongodb';
import { hashToken } from '../../auth/tokens.js';
import { createToolsApp } from '../../tools/app.ts';
import { auditWriter } from '../../tools/audit.ts';
import { alertRaiser } from '../../tools/alerts.ts';
import { createTokenGate } from '../../tools/tokens.ts';
import { hostAllowlist } from '../../tools/http.ts';

export const PORT = 4785;
export const HOST = `ottis-tools.localhost:${PORT}`;
export const HOSTS = hostAllowlist(PORT);
export const NOW = Date.parse('2026-12-09T15:00:30.000Z');
const DAY = 24 * 60 * 60 * 1000;

const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}`, import.meta.url), 'utf8'));

// --- A small Mongo stand-in ------------------------------------------------------------------------

const clone = (v) =>
  v instanceof ObjectId ? v : v instanceof Date ? new Date(v) : Array.isArray(v) ? v.map(clone) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v;
const getPath = (doc, path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), doc);
function same(a, b) {
  if (a instanceof ObjectId || b instanceof ObjectId) return a instanceof ObjectId && b instanceof ObjectId && a.equals(b);
  if (a instanceof Date || b instanceof Date) return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  return a === b;
}
const isOperator = (c) => c !== null && typeof c === 'object' && !(c instanceof ObjectId) && !(c instanceof Date) && Object.keys(c).some((k) => k.startsWith('$'));
function matches(doc, filter) {
  return Object.entries(filter).every(([k, cond]) => {
    const v = getPath(doc, k);
    if (isOperator(cond)) {
      if (Object.keys(cond).some((op) => op !== '$in')) throw new Error(`fake db: operator not supported in ${k}`);
      return cond.$in.some((c) => same(v, c));
    }
    return same(v, cond);
  });
}
function project(doc, projection) {
  if (!doc) return null;
  const c = clone(doc);
  if (!projection) return c;
  const out = {};
  if (projection._id !== 0) out._id = c._id;
  for (const [k, on] of Object.entries(projection)) if (on && k !== '_id' && k in c) out[k] = c[k];
  return out;
}
function applyUpdate(doc, update, inserting) {
  for (const [op, fields] of Object.entries(update)) {
    if (op === '$setOnInsert' && !inserting) continue;
    for (const [k, v] of Object.entries(fields)) {
      if (op === '$set' || op === '$setOnInsert') doc[k] = clone(v);
      else if (op === '$inc') doc[k] = (doc[k] ?? 0) + v;
      else throw new Error(`fake db: update ${op} not supported`);
    }
  }
}
const networkError = () => Object.assign(new Error('fake network down'), { name: 'MongoNetworkError' });

/**
 * The fake: `data` holds the collections, `ops` logs every call as {coll, op}, `down` makes every
 * call fail as a network error, `failing` (a Set of collection names) makes calls on those fail.
 */
export function fakeDb() {
  const data = new Map();
  const ops = [];
  const state = { down: false, failing: new Set() };
  const docs = (name) => {
    if (!data.has(name)) data.set(name, []);
    return data.get(name);
  };
  const guard = (name, op) => {
    ops.push({ coll: name, op });
    if (state.down || state.failing.has(name)) throw networkError();
  };
  const collection = (name) => ({
    async findOne(filter = {}, opts = {}) {
      guard(name, 'findOne');
      return project(docs(name).find((d) => matches(d, filter)), opts.projection);
    },
    find(filter = {}, opts = {}) {
      let limit = Infinity;
      const cursor = {
        sort: () => cursor,
        limit: (n) => ((limit = n), cursor),
        async toArray() {
          guard(name, 'find');
          return docs(name)
            .filter((d) => matches(d, filter))
            .slice(0, limit)
            .map((d) => project(d, opts.projection));
        },
      };
      return cursor;
    },
    async insertOne(doc) {
      guard(name, 'insertOne');
      const d = clone(doc);
      d._id ??= new ObjectId();
      if (docs(name).some((x) => same(x._id, d._id))) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000, name: 'MongoServerError' });
      docs(name).push(d);
      return { acknowledged: true, insertedId: d._id };
    },
    async insertMany(list) {
      for (const d of list) await this.insertOne(d);
    },
    async findOneAndUpdate(filter, update, opts = {}) {
      guard(name, 'findOneAndUpdate');
      let d = docs(name).find((x) => matches(x, filter));
      const before = project(d, opts.projection);
      if (!d) {
        if (!opts.upsert) return null;
        d = Object.fromEntries(Object.entries(filter).filter(([, v]) => !isOperator(v)).map(([k, v]) => [k, clone(v)]));
        applyUpdate(d, update, true);
        d._id ??= new ObjectId();
        docs(name).push(d);
      } else applyUpdate(d, update, false);
      return opts.returnDocument === 'after' ? project(d, opts.projection) : before;
    },
    async updateOne(filter, update, opts = {}) {
      guard(name, 'updateOne');
      const d = docs(name).find((x) => matches(x, filter));
      if (!d) return { matchedCount: 0 };
      applyUpdate(d, update, false);
      return { matchedCount: 1, modifiedCount: 1, upsert: opts.upsert };
    },
  });
  const db = {
    collection,
    async command(cmd) {
      ops.push({ coll: '$cmd', op: Object.keys(cmd)[0] });
      if (state.down) throw networkError();
      return { ok: 1 };
    },
  };
  return { db, data, docs, ops, state };
}

// --- Fake tokens ----------------------------------------------------------------------------------

const letters = (ch) => ch.repeat(64);
/** Raw tokens, built at run time: ottis_ and 64 letters. */
export const RAW = {
  loop: `ottis_${letters('L')}`,
  loop2: `ottis_${letters('M')}`,
  session: `ottis_${letters('S')}`,
  personal: `ottis_${letters('P')}`,
  agent: `ottis_${letters('A')}`,
  stranger: `ottis_${letters('Z')}`,
};

const statements = (scopes) => JSON.stringify(Object.fromEntries(scopes.map((s) => s.split(':')).reduce((m, [r, a]) => m.set(r, [...(m.get(r) ?? []), a]), new Map())));

/** A Better Auth apikey document as Mongo holds it. */
export function apikeyDoc(raw, kind, owner, over = {}) {
  const scopes = { loop: ['tools:loop'], session: ['tools:ask-carlos', 'tools:relay'], personal: ['policy:read'], agent: ['engine:ask'] }[kind];
  const sessionId = { loop: 'session:ottis', session: 'session:fake-builder' }[kind];
  return {
    _id: new ObjectId(),
    key: hashToken(raw),
    configId: kind,
    referenceId: owner._id,
    name: `Fake ${kind}`,
    enabled: true,
    expiresAt: new Date(NOW + 60 * DAY),
    permissions: statements(scopes),
    ...(sessionId ? { metadata: JSON.stringify({ sessionId }) } : {}),
    lastRequest: null,
    ...over,
  };
}

/** A fake database with Ottis's session, a peer session, the settings, one superadmin and a token of each kind. */
export function seededDb() {
  const f = fakeDb();
  const owner = { _id: new ObjectId(), role: 'superadmin', twoFactorEnabled: true, banned: false, email: 'fake-owner@example.test' };
  f.docs('betterauth_user').push(owner);
  f.docs('sessions').push(fixture('session/valid-ottis.json'), fixture('session/valid-peer.json'));
  f.docs('settings').push(fixture('settings/valid-main.json'));
  const keys = {
    loop: apikeyDoc(RAW.loop, 'loop', owner),
    session: apikeyDoc(RAW.session, 'session', owner),
    personal: apikeyDoc(RAW.personal, 'personal', owner),
    agent: apikeyDoc(RAW.agent, 'agent', owner),
  };
  f.docs('betterauth_apikey').push(...Object.values(keys));
  return { ...f, owner, keys };
}

// --- The service in process -----------------------------------------------------------------------

/** A policy holder stand-in: `ok` and `snapshot` set by the test. */
export function fakePolicy(ok = true) {
  const s = { ok, snapshot: ok ? { ruleset: { version: 'fake', rules: [] }, directory: {} } : null, version: 1, loadedAt: new Date(NOW) };
  return { start: async () => undefined, poll: async () => undefined, state: () => s, set: (patch) => Object.assign(s, patch) };
}

/** Starts the app on 127.0.0.1:0 with the fake database (or the deps given). */
/** A fake audit key, built at run time (at least 32 characters). */
export const HASH_KEY = `fake-audit-key-${'k'.repeat(24)}`;

export async function startApp(over = {}) {
  const f = over.fake ?? seededDb();
  const db = () => f.db;
  let clock = over.clock ?? NOW;
  const audit = auditWriter(db);
  const raise = alertRaiser(db, () => new Date(clock));
  const gate = createTokenGate({ db, audit, raise, now: () => clock });
  const policy = over.policy ?? fakePolicy(true);
  const app = createToolsApp({
    hosts: HOSTS,
    db,
    policy,
    gate,
    audit: over.audit ?? audit,
    raise,
    hashKey: over.hashKey ?? (() => HASH_KEY),
    openwa: over.openwa ?? null,
    events: over.events,
    handlers: over.handlers,
    routes: over.routes,
    now: () => new Date(clock),
  });
  const server = createServer(app.handle);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    ...f,
    fake: f,
    app,
    gate,
    policy,
    port,
    setClock: (ms) => (clock = ms),
    close: () => new Promise((resolve) => server.close(resolve)),
    request: (opts) => send(port, opts),
  };
}

/**
 * One request. `headers.host` defaults to the allowed host; `body` (a string or Buffer) is sent
 * with its length unless `chunks` is given (then chunked, written one by one).
 */
export function send(port, { method = 'GET', path = '/', headers = {}, body, chunks, token } = {}) {
  return new Promise((resolve, reject) => {
    const h = { host: HOST, ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (body !== undefined && h['content-length'] === undefined) h['content-length'] = String(Buffer.byteLength(body));
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers: h, setHost: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        let json;
        try {
          json = JSON.parse(text);
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (chunks) {
      for (const c of chunks) req.write(c);
      req.end();
    } else req.end(body);
  });
}

/** A JSON POST to /tools/v1/call with the loop token. */
export const call = (t, body, token = RAW.loop) =>
  t.request({ method: 'POST', path: '/tools/v1/call', token, headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

export const EVENT_ID = 'evt:20261209-fakeevt001';
export const TOOL_USE_ID = 'toolu_fake1';
