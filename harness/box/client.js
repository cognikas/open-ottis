// The box client (docs/phase-2b.md §8; docs/box-spike.md §5). Entry: index.js; tests use testing.js.
// Calls never throw: every outcome is {ok: true, ...} or {ok: false, code, ...}.
// One call in flight (a Mongo lease), no retries, fail closed; never log the key, addresses, prompt or answer.
// Call order: validate, paused?, key, /health, budget, lease, paused?, POST, release (health and count_tokens run outside the lease; the request timeout is cut to fit inside it).
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { readBoxConfig, readKey } from './config.js';
import { ANTHROPIC_VERSION, BOX_KINDS, KINDS, MAX_PROMPT_TOKENS, MODEL, buildRequest, countBody } from './settings.js';
import * as state from './state.js';
import { send } from './transport.js';

/** @typedef {import('./settings.js').BoxKind} BoxKind */
/** @typedef {'box-busy' | 'box-paused' | 'box-unavailable' | 'box-error' | 'max-tokens' | 'too-large' | 'invalid-request'} BoxErrorCode */
/** Whose fault a failure is: the box's (counted), auth (pauses at once), or the request's (this call only). */
/** @typedef {'box' | 'auth' | 'request'} Fault */

export const BOX_ERROR_CODES = Object.freeze(
  /** @type {BoxErrorCode[]} */ (['box-busy', 'box-paused', 'box-unavailable', 'box-error', 'max-tokens', 'too-large', 'invalid-request']),
);

const PAUSE_AFTER = 3;
const PROBE_EVERY_MS = 60_000;
const ALERT_EVERY_MS = 60 * 60_000;
const LEASE_WAIT_MS = 30_000;
/** The lease outlives the call's own timeout by this much. */
const LEASE_GRACE_MS = 5_000;
/** Mongo reads inside the leased section give up after this. */
const LEASED_READ_MAX_MS = 2_000;
const POLL_FIRST_MS = 250;
const POLL_MAX_MS = 2_000;
/** A backstop on the polls, should a clock not move. */
const MAX_POLLS = 200;
const DEFAULT_LIMITS = Object.freeze({ connect: 5_000, health: 8_000, count: 10_000 });
const MAX_ANSWER_BYTES = 1024 * 1024;
const MAX_SMALL_BYTES = 64 * 1024;
/** Tokens the chat template adds beyond the messages' JSON. */
const TEMPLATE_MARGIN = 256;
const PREFIX_CACHE_MAX = 16;
/** The one-message body for counting a prefix, and for an auth probe. */
const PING = Object.freeze([Object.freeze({ role: 'user', content: 'ping' })]);
const AUTH_STATUSES = new Set([401, 403]);
const STOP_REASONS = new Set(['end_turn', 'tool_use', 'stop_sequence']);
const ERROR_TYPE_RE = /^[a-z_]{1,60}$/;
const HOLDER_RE = /^[a-z][a-z0-9-]{0,39}$/;
const TIMING_FIELDS = Object.freeze(['prompt_n', 'cache_n', 'prompt_ms', 'predicted_per_second', 'draft_n']);

/** @param {unknown} v @returns {v is Record<string, any>} */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** @param {unknown} v */
const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
/** @param {number} t0 */
const msSince = (t0) => Math.round(performance.now() - t0);

/** @param {string} text */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The box's error in either shape; only the type is kept, never the message (it could quote the request).
 * @param {number} status
 * @param {unknown} json
 */
function boxError(status, json) {
  const errorBody = isObject(json) && (json.type === 'error' || json.error != null);
  if (status >= 200 && status < 300 && !errorBody) return null;
  const type = errorBody && isObject(json.error) ? json.error.type : undefined;
  return { status, errorType: typeof type === 'string' && ERROR_TYPE_RE.test(type) ? type : undefined };
}

/**
 * @typedef {object} BoxUsage
 * @property {number | null} inputTokens  uncached tokens only
 * @property {number | null} outputTokens
 * @property {number | null} cacheReadInputTokens
 */
/**
 * @typedef {object} BoxOk
 * @property {true} ok
 * @property {BoxKind} kind
 * @property {'end_turn' | 'tool_use' | 'stop_sequence'} stopReason
 * @property {Record<string, unknown>[]} content  as returned, thinking blocks included
 * @property {BoxUsage} usage
 * @property {number} latencyMs
 * @property {number} waitedMs  for the slot
 */
/**
 * @typedef {object} BoxFailure
 * @property {false} ok
 * @property {BoxErrorCode} code
 * @property {BoxKind} [kind]
 * @property {string} [reason]
 * @property {number} [status]  the box's HTTP status, when it answered
 * @property {string} [errorType]  the box's error type, never its message
 * @property {BoxUsage} [usage]
 * @property {number} [promptTokens]  from count_tokens
 * @property {number} [latencyMs]
 * @property {number} [waitedMs]
 */
/** @typedef {BoxOk | BoxFailure} BoxResult */
/** @typedef {{ code: BoxErrorCode, reason: string, status?: number, errorType?: string }} Fail */

/** @param {unknown} u @returns {BoxUsage} */
function usageOf(u) {
  const x = isObject(u) ? u : {};
  return { inputTokens: num(x.input_tokens), outputTokens: num(x.output_tokens), cacheReadInputTokens: num(x.cache_read_input_tokens) };
}

/** llama.cpp's extra timings: numbers only. @param {unknown} t */
function timingsOf(t) {
  if (!isObject(t)) return undefined;
  /** @type {Record<string, number>} */
  const out = {};
  for (const f of TIMING_FIELDS) {
    const v = num(t[f]);
    if (v != null) out[f] = v;
  }
  return out;
}

/** A log entry: only the fields that are set. Every value is a number, a boolean, a fixed word or the timings. */
function entry(fields) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) out[k] = v;
  return out;
}

/**
 * @param {Partial<Record<string, number>> | undefined} overrides
 * @returns {Readonly<Record<string, number>>}
 */
function limitsFrom(overrides) {
  /** @type {Record<string, number>} */
  const limits = { ...DEFAULT_LIMITS };
  for (const k of BOX_KINDS) limits[k] = KINDS[k].timeoutMs;
  for (const [k, v] of Object.entries(overrides ?? {})) {
    if (!Object.hasOwn(limits, k)) throw new TypeError(`timeoutsMs.${k} is not a timeout of the box client`);
    if (!Number.isInteger(v) || /** @type {number} */ (v) <= 0 || /** @type {number} */ (v) > limits[k]) {
      throw new TypeError(`timeoutsMs.${k} may only shorten its default`);
    }
    limits[k] = /** @type {number} */ (v);
  }
  return Object.freeze(limits);
}

/**
 * @typedef {object} BoxClientOptions
 * @property {import('./state.js').BoxStateCollection} boxState  the box_state collection
 * @property {(type: 'box.paused' | 'box.resumed', ids: Record<string, string | number>) => unknown} raiseAlert
 * @property {string} holder  who holds the slot, e.g. 'loop' or 'tools'
 * @property {(entry: Record<string, unknown>) => void} [log]
 */

/**
 * Test hooks: production passes only env (process.env). testing.js passes the rest.
 * @typedef {object} BoxClientHooks
 * @property {Record<string, string | undefined>} env
 * @property {import('node:net').LookupFunction} [lookup]  DNS lookup for the requests
 * @property {() => number} [now]  the clock for leases and the pause, in ms
 * @property {(ms: number) => Promise<unknown>} [sleep]  between lease polls
 * @property {(fn: () => void, ms: number) => any} [setInterval]  the probe timer
 * @property {(timer: any) => void} [clearInterval]
 * @property {Partial<Record<BoxKind | 'connect' | 'health' | 'count', number>>} [timeoutsMs]  may only shorten
 */

/**
 * @param {BoxClientOptions} options
 * @param {BoxClientHooks} hooks
 */
export function makeBoxClient(options, hooks) {
  const o = options ?? /** @type {BoxClientOptions} */ ({});
  const col = o.boxState;
  if (!col || typeof col.findOne !== 'function' || typeof col.findOneAndUpdate !== 'function' || typeof col.updateOne !== 'function') {
    throw new TypeError('boxState must be the box_state collection');
  }
  if (typeof o.raiseAlert !== 'function') throw new TypeError('raiseAlert must be a function');
  if (typeof o.holder !== 'string' || !HOLDER_RE.test(o.holder)) throw new TypeError('holder must be a short lowercase name, such as loop or tools');
  if (o.log !== undefined && typeof o.log !== 'function') throw new TypeError('log must be a function');
  const holder = o.holder;
  const raiseAlert = o.raiseAlert;
  const logFn = o.log ?? (() => {});
  const now = hooks.now ?? Date.now;
  const sleep = hooks.sleep ?? ((ms) => delay(ms));
  const setTimer = hooks.setInterval ?? globalThis.setInterval;
  const clearTimer = hooks.clearInterval ?? globalThis.clearInterval;
  const config = readBoxConfig(hooks.env);
  const limits = limitsFrom(hooks.timeoutsMs);
  const lookup = hooks.lookup;

  /** Before the first call after start, and after any fault. */
  let needsHealth = true;
  /** @type {any} */
  let probeTimer = null;
  let probing = false;
  let closed = false;
  /** Prefix tokens by the hash of {tools, system}. */
  /** @type {Map<string, number>} */
  const prefixCache = new Map();

  const at = () => new Date(now());
  /** @param {Record<string, unknown>} fields */
  const log = (fields) => {
    try {
      logFn(entry(fields));
    } catch {
      // A broken logger never breaks a call.
    }
  };

  /** @param {Omit<import('./transport.js').ExchangeOptions, 'connectTimeoutMs' | 'lookup'>} opts */
  const request = (opts) => send(config.addresses, { ...opts, connectTimeoutMs: limits.connect, lookup });

  /** @param {string} key */
  const keyHeaders = (key) => ({
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': ANTHROPIC_VERSION,
    'x-api-key': key,
  });

  /**
   * @param {'box.paused' | 'box.resumed'} type
   * @param {Record<string, string | number>} ids
   */
  async function alert(type, ids) {
    try {
      await raiseAlert(type, ids);
    } catch {
      log({ event: 'box.alert', holder, ok: false, type });
    }
  }

  /**
   * A transport result as a failure and whose fault it is, or the parsed 2xx answer.
   * @param {import('./transport.js').SendResult} r
   * @returns {{ fail: Fail, fault: Fault } | { fail?: undefined, fault?: undefined, status: number, json: unknown }}
   */
  function classify(r) {
    if (!r.ok) {
      if (r.failure === 'too-big') return { fault: 'box', fail: { code: 'box-error', reason: 'too-big' } };
      return { fault: 'box', fail: { code: 'box-unavailable', reason: r.failure ?? 'network' } };
    }
    const status = r.status ?? 0;
    const json = parseJson(r.text ?? '');
    const err = boxError(status, json);
    if (!err) return { status, json };
    /** @type {Fail} */
    const fail = { code: 'box-error', reason: 'error-response', status, errorType: err.errorType };
    if (AUTH_STATUSES.has(status)) return { fault: 'auth', fail: { ...fail, reason: 'auth' } };
    // a 4xx other than auth fails this call only
    if (status >= 400 && status < 500) return { fault: 'request', fail: { ...fail, reason: 'rejected' } };
    return { fault: 'box', fail };
  }

  // --- health, faults and the pause ------------------------------------------------------------

  /** GET /health, no key. @returns {Promise<boolean>} */
  async function checkHealth() {
    const t0 = performance.now();
    const r = await request({ method: 'GET', path: '/health', headers: { accept: 'application/json' }, timeoutMs: limits.health, maxBytes: MAX_SMALL_BYTES });
    const json = r.ok ? parseJson(r.text ?? '') : undefined;
    const ok = r.ok && r.status === 200 && isObject(json) && json.status === 'ok';
    log({
      event: 'box.health',
      holder,
      ok,
      address: r.address,
      fallback: r.fallback,
      status: r.status,
      reason: ok ? undefined : (r.failure ?? 'not-ok'),
      err_code: r.errCode,
      latency_ms: msSince(t0),
    });
    return ok;
  }

  /**
   * box.paused, if this pause may raise it (once an hour per cause, across clients).
   * @param {import('./state.js').PauseCause} cause
   * @param {Record<string, string | number>} ids
   */
  async function alertPaused(cause, ids) {
    const t = now();
    let claimed;
    try {
      claimed = await state.claimPauseAlert(col, { cause, now: new Date(t), before: new Date(t - ALERT_EVERY_MS) });
    } catch {
      log({ event: 'box.state', holder, ok: false, reason: 'alert-claim' });
      return;
    }
    if (claimed) await alert('box.paused', ids);
    else log({ event: 'box.alert', holder, type: 'box.paused', ok: false, reason: 'once-an-hour' });
  }

  /**
   * @param {import('./state.js').PauseCause} cause
   * @param {Record<string, string | number>} ids
   */
  async function pauseFor(cause, ids) {
    let pausedNow;
    try {
      pausedNow = await state.pause(col, at(), cause);
    } catch {
      log({ event: 'box.state', holder, ok: false, reason: 'pause' });
      return;
    }
    startProbing();
    if (pausedNow) {
      log({ event: 'box.paused', holder, cause, ...ids });
      await alertPaused(cause, ids);
    }
  }

  /** @param {string} reason */
  async function countFailure(reason) {
    needsHealth = true;
    let failures;
    try {
      failures = await state.recordFailure(col, { now: at(), reason });
    } catch {
      log({ event: 'box.state', holder, ok: false, reason: 'record-failure' });
      return;
    }
    if (failures >= PAUSE_AFTER) await pauseFor('failures', { count: failures, code: reason });
  }

  /**
   * @param {Fault | undefined} fault
   * @param {string} reason
   */
  async function onFault(fault, reason) {
    if (fault === 'box') await countFailure(reason);
    else if (fault === 'auth') await pauseFor('auth', { code: 'auth' });
    // 'request': this call only.
  }

  async function countSuccess() {
    try {
      await state.recordSuccess(col, at());
    } catch {
      log({ event: 'box.state', holder, ok: false, reason: 'record-success' });
    }
  }

  function startProbing() {
    if (probeTimer || closed) return;
    probeTimer = setTimer(() => void probe(), PROBE_EVERY_MS);
    probeTimer?.unref?.();
  }

  function stopProbing() {
    if (!probeTimer) return;
    clearTimer(probeTimer);
    probeTimer = null;
  }

  /** The key works: readable, and a keyed count_tokens on one short message passes. */
  async function checkKey() {
    const k = await readKey(config.keyFile);
    if (!k.ok) {
      log({ event: 'box.key', holder, ok: false, reason: k.reason });
      return false;
    }
    return !(await countTokens(k.key, { model: MODEL, messages: PING }, 'probe')).fail;
  }

  /**
   * While paused: one probe per 60 s across clients; /health must pass, and after an auth pause a keyed count_tokens too.
   * @returns {Promise<{ paused: boolean | null }>}  null: unknown (Mongo did not answer, or a probe is running)
   */
  async function probe() {
    if (probing) return { paused: null };
    probing = true;
    try {
      let health;
      try {
        health = await state.readHealth(col);
      } catch {
        return { paused: null };
      }
      if (!health.paused) {
        stopProbing();
        return { paused: false };
      }
      const t = now();
      let claimed;
      try {
        claimed = await state.claimProbe(col, { now: new Date(t), before: new Date(t - PROBE_EVERY_MS) });
      } catch {
        return { paused: true };
      }
      if (!claimed) return { paused: true };
      let ok = await checkHealth();
      if (ok && health.cause === 'auth') ok = await checkKey();
      log({ event: 'box.probe', holder, ok, cause: health.cause });
      if (!ok) {
        try {
          await state.noteProbeFailure(col, at());
        } catch {
          // Still paused; the note is only a record.
        }
        return { paused: true };
      }
      needsHealth = false;
      let r;
      try {
        r = await state.resume(col, at());
      } catch {
        return { paused: true };
      }
      if (r.resumed) {
        log({ event: 'box.resumed', holder, cause: health.cause });
        if (r.alerted) await alert('box.resumed', {});
      }
      stopProbing();
      return { paused: false };
    } finally {
      probing = false;
    }
  }

  // --- the budget and the lease ----------------------------------------------------------------

  /**
   * POST /v1/messages/count_tokens. Any failure fails closed: the call is not made.
   * @param {string} key
   * @param {Record<string, unknown>} body  what to count
   * @param {'prefix' | 'call' | 'probe'} what  for the log
   * @returns {Promise<{ tokens: number, fail?: undefined, fault?: undefined } | { fail: Fail, fault: Fault }>}
   */
  async function countTokens(key, body, what) {
    const t0 = performance.now();
    const r = await request({
      method: 'POST',
      path: '/v1/messages/count_tokens',
      headers: keyHeaders(key),
      body: JSON.stringify(body),
      timeoutMs: limits.count,
      maxBytes: MAX_SMALL_BYTES,
    });
    const c = classify(r);
    /** @type {{ fail: Fail, fault: Fault } | null} */
    let failed = c.fail ? { fail: c.fail, fault: c.fault } : null;
    let tokens;
    if (!c.fail) {
      tokens = isObject(c.json) ? c.json.input_tokens : undefined;
      if (!Number.isInteger(tokens) || tokens < 0) failed = { fail: { code: 'box-error', reason: 'malformed' }, fault: 'box' };
    }
    log({
      event: 'box.count',
      holder,
      what,
      ok: !failed,
      address: r.address,
      fallback: r.fallback,
      status: r.status,
      reason: failed?.fail.reason,
      err_code: r.errCode,
      input_tokens: failed ? undefined : tokens,
      latency_ms: msSince(t0),
    });
    return failed ?? { tokens: /** @type {number} */ (tokens) };
  }

  /**
   * The tools and system prefix's tokens, counted once per distinct prefix.
   * @param {string} key
   * @param {Record<string, unknown>} body
   */
  async function prefixTokens(key, body) {
    if (body.tools === undefined && body.system === undefined) return { tokens: 0 };
    const hash = createHash('sha256').update(JSON.stringify({ tools: body.tools, system: body.system })).digest('hex');
    const cached = prefixCache.get(hash);
    if (cached !== undefined) return { tokens: cached };
    const counted = await countTokens(key, { ...countBody(body), messages: PING }, 'prefix');
    if (counted.fail) return counted;
    if (prefixCache.size >= PREFIX_CACHE_MAX) prefixCache.delete(/** @type {string} */ (prefixCache.keys().next().value));
    prefixCache.set(hash, counted.tokens);
    return counted;
  }

  /**
   * @param {string} callId
   * @param {number} timeoutMs  the call's own; the lease lasts that plus the grace
   * @returns {Promise<{ taken: true, untilMs: number } | { taken: false, why: 'busy' | 'state' }>}
   */
  async function acquire(callId, timeoutMs) {
    const deadline = now() + LEASE_WAIT_MS;
    let wait = POLL_FIRST_MS;
    for (let polls = 0; polls < MAX_POLLS; polls++) {
      const t = now();
      const untilMs = t + timeoutMs + LEASE_GRACE_MS;
      try {
        if (await state.takeSlot(col, { holder, callId, now: new Date(t), until: new Date(untilMs) })) return { taken: true, untilMs };
      } catch {
        return { taken: false, why: 'state' };
      }
      const left = deadline - now();
      if (left <= 0) return { taken: false, why: 'busy' };
      await sleep(Math.min(wait, left));
      wait = Math.min(wait * 2, POLL_MAX_MS);
    }
    return { taken: false, why: 'busy' };
  }

  /** @param {string} callId */
  async function release(callId) {
    try {
      await state.releaseSlot(col, callId);
    } catch {
      // The lease expires by itself at `until`.
      log({ event: 'box.lease', holder, ok: false, reason: 'release' });
    }
  }

  // --- one call --------------------------------------------------------------------------------

  /**
   * The result, and its one log line.
   * @param {{ kind?: BoxKind, effort?: string }} base
   * @param {Record<string, any>} f
   * @param {number} started
   * @returns {BoxResult}
   */
  function finish(base, f, started) {
    log({
      event: 'box.call',
      holder,
      kind: base.kind,
      model: MODEL,
      effort: base.effort,
      ok: f.ok === true,
      code: f.code,
      reason: f.reason,
      status: f.status,
      error_type: f.errorType,
      err_code: f.errCode,
      address: f.address,
      fallback: f.fallback,
      stop_reason: f.stopReason,
      input_tokens: f.usage?.inputTokens,
      output_tokens: f.usage?.outputTokens,
      cache_read_input_tokens: f.usage?.cacheReadInputTokens,
      prompt_tokens: f.promptTokens,
      timings: f.timings,
      latency_ms: f.latencyMs,
      waited_ms: f.waitedMs,
      lease_kept: f.leaseKept || undefined,
      total_ms: msSince(started),
    });
    if (f.ok === true) {
      return {
        ok: true,
        kind: /** @type {BoxKind} */ (base.kind),
        stopReason: f.stopReason,
        content: f.content,
        usage: f.usage,
        latencyMs: f.latencyMs,
        waitedMs: f.waitedMs,
      };
    }
    /** @type {BoxFailure} */
    const out = { ok: false, code: f.code };
    if (base.kind) out.kind = base.kind;
    if (f.reason) out.reason = f.reason;
    if (f.status) out.status = f.status;
    if (f.errorType) out.errorType = f.errorType;
    if (f.usage) out.usage = f.usage;
    if (f.promptTokens != null) out.promptTokens = f.promptTokens;
    if (f.latencyMs != null) out.latencyMs = f.latencyMs;
    if (f.waitedMs != null) out.waitedMs = f.waitedMs;
    return out;
  }

  /**
   * One call to the box.
   * @param {{ kind: BoxKind, system?: unknown, messages: unknown[], tools?: unknown[] }} input
   * @returns {Promise<BoxResult>}
   */
  async function call(input) {
    const started = performance.now();
    const built = buildRequest(input);
    if (!built.ok) {
      const k = isObject(input) && typeof input.kind === 'string' && Object.hasOwn(KINDS, input.kind) ? /** @type {BoxKind} */ (input.kind) : undefined;
      return finish({ kind: k }, { code: built.code, reason: built.reason }, started);
    }
    const { kind, settings, body, text } = built;
    const base = { kind, effort: settings.effort };

    let health;
    try {
      health = await state.readHealth(col);
    } catch {
      return finish(base, { code: 'box-unavailable', reason: 'state' }, started);
    }
    if (health.paused) {
      startProbing();
      return finish(base, { code: 'box-paused', reason: health.cause }, started);
    }

    const k = await readKey(config.keyFile);
    if (!k.ok) {
      // A missing or bad key file is an auth fault: every client stops until a keyed probe passes.
      await pauseFor('auth', { code: 'auth' });
      return finish(base, { code: 'box-unavailable', reason: 'key' }, started);
    }
    const key = k.key;

    // /health first after start, after a fault, or while the shared failure count is above 0
    if (needsHealth || health.failures > 0) {
      if (!(await checkHealth())) {
        await countFailure('health');
        return finish(base, { code: 'box-unavailable', reason: 'health' }, started);
      }
      needsHealth = false;
    }

    // the budget: prefix tokens + the messages' UTF-8 bytes bound the prompt (a token is at least a byte)
    const prefix = await prefixTokens(key, body);
    if (prefix.fail) {
      await onFault(prefix.fault, prefix.fail.reason);
      return finish(base, { ...prefix.fail, reason: prefix.fault === 'auth' ? 'auth' : 'count-tokens' }, started);
    }
    if (prefix.tokens > MAX_PROMPT_TOKENS) return finish(base, { code: 'too-large', reason: 'tokens', promptTokens: prefix.tokens }, started);
    let promptTokens;
    if (prefix.tokens + Buffer.byteLength(JSON.stringify(body.messages)) + TEMPLATE_MARGIN > MAX_PROMPT_TOKENS) {
      const counted = await countTokens(key, countBody(body), 'call');
      if (counted.fail) {
        await onFault(counted.fault, counted.fail.reason);
        return finish(base, { ...counted.fail, reason: counted.fault === 'auth' ? 'auth' : 'count-tokens' }, started);
      }
      promptTokens = counted.tokens;
      if (promptTokens > MAX_PROMPT_TOKENS) return finish(base, { code: 'too-large', reason: 'tokens', promptTokens }, started);
    }

    const kindTimeoutMs = limits[kind];
    const callId = randomUUID();
    const waitStart = performance.now();
    const lease = await acquire(callId, kindTimeoutMs);
    const waitedMs = msSince(waitStart);
    if (!lease.taken) {
      // A failed take may still have written (its reply lost): free it, by this callId only.
      if (lease.why === 'state') await release(callId);
      return finish(base, lease.why === 'busy' ? { code: 'box-busy', waitedMs } : { code: 'box-unavailable', reason: 'state', waitedMs }, started);
    }
    let keepLease = false;
    try {
      // a pause may have come while waiting; a bounded read, so the lease is not spent on Mongo
      try {
        const h = await state.readHealth(col, { maxTimeMS: LEASED_READ_MAX_MS });
        if (h.paused) {
          startProbing();
          return finish(base, { code: 'box-paused', reason: h.cause, waitedMs }, started);
        }
      } catch {
        return finish(base, { code: 'box-unavailable', reason: 'state', waitedMs }, started);
      }

      // The request must end inside the lease, with the grace to spare.
      const timeoutMs = Math.min(kindTimeoutMs, lease.untilMs - now() - LEASE_GRACE_MS);
      if (timeoutMs <= 0) return finish(base, { code: 'box-busy', reason: 'lease', waitedMs }, started);

      const t0 = performance.now();
      const r = await request({ method: 'POST', path: '/v1/messages', headers: keyHeaders(key), body: text, timeoutMs, maxBytes: MAX_ANSWER_BYTES });
      // sent but unanswered (timeout, broken connection): keep the lease, the box may still be generating
      keepLease = !r.ok && (r.failure === 'timeout' || r.failure === 'network');
      const net = { address: r.address, fallback: r.fallback, latencyMs: msSince(t0), waitedMs, promptTokens, errCode: r.ok ? undefined : r.errCode, leaseKept: keepLease };
      const c = classify(r);
      if (c.fail) {
        await onFault(c.fault, c.fail.reason);
        return finish(base, { ...c.fail, ...net }, started);
      }
      const msg = c.json;
      const wellFormed =
        isObject(msg) &&
        Array.isArray(msg.content) &&
        msg.content.every((b) => isObject(b) && typeof b.type === 'string') &&
        (STOP_REASONS.has(msg.stop_reason) || msg.stop_reason === 'max_tokens');
      if (!wellFormed) {
        await countFailure('malformed');
        return finish(base, { code: 'box-error', reason: 'malformed', status: c.status, ...net }, started);
      }
      await countSuccess();
      const meta = { ...net, status: c.status, stopReason: msg.stop_reason, usage: usageOf(msg.usage), timings: timingsOf(msg.timings) };
      // a max_tokens stop is a failed turn (docs/box-spike.md §5); the box is fine
      if (msg.stop_reason === 'max_tokens') return finish(base, { code: 'max-tokens', reason: 'max_tokens', ...meta }, started);
      return finish(base, { ok: true, content: msg.content, ...meta }, started);
    } finally {
      if (!keepLease) await release(callId);
    }
  }

  /**
   * The shared health record. A pause seen here starts the probe timer, as one seen by a call does: a client that
   * only reads the status (the loop, restarted while paused) still lifts the pause once the box is back.
   * @returns {Promise<{ paused: boolean, failures: number, cause: 'failures' | 'auth' | null } | null>} null when Mongo does not answer
   */
  async function status() {
    let health;
    try {
      health = await state.readHealth(col);
    } catch {
      return null;
    }
    if (health.paused) startProbing();
    return health;
  }

  /** Stops the probe timer. Calls still work; a later pause starts no timer. */
  function close() {
    closed = true;
    stopProbing();
  }

  return Object.freeze({ call, probe, status, close });
}
