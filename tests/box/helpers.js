// Fakes for the box client's tests: a fake box server on 127.0.0.1, box_state, clock, probe timer, key file.
// Never the real box; the key and every text are fake.
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBoxClientForTests } from '../../harness/box/testing.js';

export const FAKE_KEY = 'fake-box-key';

/** Markers that must never reach a log line or an error result. */
export const MARK = Object.freeze({
  system: 'fakesystemmarker',
  event: 'fakeeventmarker',
  toolDescription: 'faketooldescmarker',
  toolInput: 'faketoolinputmarker',
  answer: 'fakeanswermarker',
  boxMessage: 'fakeboxerrormarker',
});

export function keyFile() {
  const dir = mkdtempSync(join(tmpdir(), 'ottis-box-test-'));
  const file = join(dir, 'box_key');
  writeFileSync(file, `${FAKE_KEY}\n`);
  return {
    file,
    /** @param {string} key */
    write: (key) => writeFileSync(file, key),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
}

export const TOOL = Object.freeze({
  name: 'no_action',
  description: `Ends the event without doing anything. ${MARK.toolDescription}`,
  input_schema: { type: 'object', properties: { reason: { type: 'string' } }, required: ['reason'], additionalProperties: false },
});

/** A caller's input: one user turn, and (for the loop) an assistant turn with a tool_use. */
export function input(kind = 'loop', extra = {}) {
  return {
    kind,
    system: `You act for a fake person. ${MARK.system}`,
    messages: [
      { role: 'user', content: `fake event text ${MARK.event}` },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'fakeToolUseOne', name: 'no_action', input: { reason: MARK.toolInput } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'fakeToolUseOne', content: 'ok' }] },
    ],
    tools: [TOOL],
    ...extra,
  };
}

/** A box answer, as llama.cpp returns it. */
export function message(extra = {}) {
  return {
    id: 'chatcmpl-fake',
    type: 'message',
    role: 'assistant',
    model: 'local-coder',
    content: [
      { type: 'thinking', thinking: 'fake thought', signature: '' },
      { type: 'text', text: `fake answer ${MARK.answer}` },
      { type: 'tool_use', id: 'fakeToolUseTwo', name: 'no_action', input: { reason: `fake ${MARK.answer}` } },
    ],
    stop_reason: 'tool_use',
    stop_sequence: null,
    usage: { input_tokens: 235, output_tokens: 86, cache_read_input_tokens: 2200 },
    timings: { prompt_n: 235, cache_n: 2200, prompt_ms: 250.5, predicted_per_second: 58.2, draft_n: 40, predicted_n: 86 },
    ...extra,
  };
}

/** Is this count_tokens body the client's one-message ping (a prefix count, or an auth probe)? */
export const isPing = (body) => body?.messages?.length === 1 && body.messages[0].content === 'ping';

/**
 * A fake count_tokens: the prefix (a ping body) gets `prefix` tokens; a full call gets `call`
 * (a number, or a function of the body; by default a quarter of its JSON bytes).
 */
export function countTokens({ prefix = 2403, call = (body) => Math.ceil(Buffer.byteLength(JSON.stringify(body)) / 4) } = {}) {
  return (req, res, recorded) => {
    const n = isPing(recorded.body) ? prefix : typeof call === 'function' ? call(recorded.body) : call;
    sendJson(res, 200, { input_tokens: n });
  };
}

/** @param {http.ServerResponse} res */
export function sendJson(res, status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/**
 * The fake box. Handlers are keyed "METHOD path" and may be replaced by a test; each gets
 * (req, res, recorded). Every request is recorded with its headers and parsed body.
 */
export async function fakeBox(overrides = {}) {
  /** @type {{ method: string, path: string, headers: http.IncomingHttpHeaders, body: any }[]} */
  const requests = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const handlers = {
    'GET /health': (req, res) => sendJson(res, 200, { status: 'ok' }),
    'POST /v1/messages': (req, res) => sendJson(res, 200, message()),
    'POST /v1/messages/count_tokens': countTokens(),
    ...overrides,
  };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    const recorded = { method: req.method, path: req.url, headers: req.headers, body: text ? JSON.parse(text) : undefined };
    requests.push(recorded);
    const handler = handlers[`${req.method} ${req.url}`];
    if (!handler) return sendJson(res, 404, { error: { code: 404, message: 'File Not Found', type: 'not_found_error' } });
    const model = req.url === '/v1/messages';
    if (model) maxInFlight = Math.max(maxInFlight, ++inFlight);
    try {
      await handler(req, res, recorded);
    } finally {
      if (model) inFlight--;
    }
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    handlers,
    requests,
    paths: () => requests.map((r) => `${r.method} ${r.path}`),
    messages: () => requests.filter((r) => r.path === '/v1/messages'),
    get maxInFlight() {
      return maxInFlight;
    },
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An address nothing listens on: connecting is refused at once. */
export async function closedUrl() {
  const server = net.createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return `http://127.0.0.1:${port}/`;
}

/** Resolves when `check()` holds, polling in real time (for a request to reach the fake box). */
export async function until(check, ms = 5000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A clock that moves only when told; its sleep moves it (and yields to I/O). */
export function fakeClock(start = Date.UTC(2026, 11, 9, 15, 0, 0)) {
  let t = start;
  const clock = {
    sleeps: 0,
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
    sleep: async (ms) => {
      clock.sleeps++;
      t += ms;
      await new Promise((r) => setTimeout(r, 1));
    },
  };
  return clock;
}

/** The probe timer, held instead of run: tests call client.probe() themselves. */
export function fakeTimers() {
  const timers = new Set();
  return {
    setInterval: (fn, ms) => {
      const timer = { fn, ms };
      timers.add(timer);
      return timer;
    },
    clearInterval: (timer) => timers.delete(timer),
    get active() {
      return timers.size;
    },
    get intervals() {
      return [...timers].map((t) => t.ms);
    },
    /** Runs each held timer's callback once, as its interval would. */
    fire() {
      for (const t of [...timers]) t.fn();
    },
  };
}

// --- a fake box_state collection -------------------------------------------------------------
// Only the operators harness/box/state.js uses, atomic, E11000 on a held _id, and migration 0007's validator;
// anything else throws, so a new filter in the client fails here.

const isOp = (v) => v !== null && typeof v === 'object' && !(v instanceof Date);
const clone = (doc) => (doc == null ? null : structuredClone(doc));

function same(v, x) {
  if (x === null) return v === null || v === undefined;
  if (x instanceof Date) return v instanceof Date && v.getTime() === x.getTime();
  return v === x;
}

function matchField(v, cond) {
  if (!isOp(cond)) return same(v, cond);
  for (const [op, x] of Object.entries(cond)) {
    if (op === '$lte') {
      if (!(v instanceof Date && x instanceof Date) || !(v.getTime() <= x.getTime())) return false;
    } else if (op === '$gt') {
      if (typeof v !== 'number' || !(v > x)) return false;
    } else if (op === '$ne') {
      if (same(v, x)) return false;
    } else throw new Error(`fake box_state: unsupported ${op}`);
  }
  return true;
}

function matches(doc, filter) {
  for (const [k, cond] of Object.entries(filter)) {
    if (k === '$or') {
      if (!cond.some((f) => matches(doc, f))) return false;
    } else if (k.startsWith('$')) throw new Error(`fake box_state: unsupported ${k}`);
    else if (!matchField(doc[k], cond)) return false;
  }
  return true;
}

function apply(doc, update) {
  for (const [op, fields] of Object.entries(update)) {
    if (op === '$set') Object.assign(doc, structuredClone(fields));
    else if (op === '$inc') for (const [k, n] of Object.entries(fields)) doc[k] = (doc[k] ?? 0) + n;
    else throw new Error(`fake box_state: unsupported ${op}`);
  }
}

const invalid = () => Object.assign(new Error('Document failed validation'), { code: 121 });

/** db/migrations/0007-tools-collections.js, BOX_STATE_SCHEMA. */
function validate(doc) {
  if (typeof doc._id !== 'string' || doc._id.length < 1 || doc._id.length > 64) throw invalid();
  for (const k of ['holder', 'callId']) {
    if (k in doc && doc[k] !== null && (typeof doc[k] !== 'string' || doc[k].length > 100)) throw invalid();
  }
  if ('until' in doc && doc.until !== null && !(doc.until instanceof Date)) throw invalid();
}

export class FakeBoxState {
  constructor() {
    /** @type {Map<string, any>} */
    this.docs = new Map();
    /** @type {{ op: string, filter: any }[]} */
    this.ops = [];
    /** @type {null | ((op: string, filter: any) => boolean)} */
    this.failWhen = null;
  }

  async #enter(op, filter, options) {
    await Promise.resolve();
    this.ops.push({ op, filter, options });
    if (typeof filter?._id !== 'string') throw new Error('fake box_state: every filter names its _id');
    if (this.failWhen?.(op, filter)) throw new Error('fake mongo is down');
  }

  doc(id) {
    return clone(this.docs.get(id) ?? null);
  }

  async findOne(filter, options) {
    await this.#enter('findOne', filter, options);
    const doc = this.docs.get(filter._id);
    return doc && matches(doc, filter) ? clone(doc) : null;
  }

  async findOneAndUpdate(filter, update, options = {}) {
    await this.#enter('findOneAndUpdate', filter, options);
    const doc = this.docs.get(filter._id);
    if (doc && matches(doc, filter)) {
      const before = clone(doc);
      const next = clone(doc);
      apply(next, update);
      validate(next);
      this.docs.set(filter._id, next);
      return options.returnDocument === 'after' ? clone(next) : before;
    }
    if (!options.upsert) return null;
    if (doc) throw Object.assign(new Error('E11000 duplicate key error'), { code: 11000 });
    const fresh = {};
    for (const [k, v] of Object.entries(filter)) if (!k.startsWith('$') && !isOp(v)) fresh[k] = v;
    apply(fresh, update);
    validate(fresh);
    this.docs.set(filter._id, fresh);
    return options.returnDocument === 'after' ? clone(fresh) : null;
  }

  async updateOne(filter, update, options = {}) {
    await this.#enter('updateOne', filter, options);
    const doc = this.docs.get(filter._id);
    if (doc && matches(doc, filter)) {
      const next = clone(doc);
      apply(next, update);
      validate(next);
      this.docs.set(filter._id, next);
      return { matchedCount: 1, modifiedCount: 1 };
    }
    if (options.upsert && !doc) {
      const fresh = { _id: filter._id };
      apply(fresh, update);
      validate(fresh);
      this.docs.set(filter._id, fresh);
      return { matchedCount: 0, modifiedCount: 0, upsertedCount: 1 };
    }
    return { matchedCount: 0, modifiedCount: 0 };
  }
}

/**
 * A client wired to fakes, through the test-only factory (harness/box/testing.js). Returns the client with what it logged and raised.
 * @param {{ lan?: string, tailscale?: string, key?: string, state?: FakeBoxState, clock?: ReturnType<typeof fakeClock>, timers?: ReturnType<typeof fakeTimers>, holder?: string, [k: string]: any }} o
 */
export function makeClient(o) {
  const { lan, tailscale, key, state = new FakeBoxState(), clock = fakeClock(), timers = fakeTimers(), holder = 'tools', ...rest } = o;
  const logs = [];
  const alerts = [];
  const env = {};
  if (lan) env.OTTIS_BOX_LAN_URL = lan;
  if (tailscale) env.OTTIS_BOX_TAILSCALE_URL = tailscale;
  if (key) env.OTTIS_BOX_KEY_FILE = key;
  const client = createBoxClientForTests({
    boxState: state,
    raiseAlert: (type, ids) => {
      alerts.push({ type, ids });
    },
    holder,
    log: (entry) => logs.push(entry),
    env,
    now: clock.now,
    sleep: clock.sleep,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    ...rest,
  });
  return { client, logs, alerts, state, clock, timers };
}
