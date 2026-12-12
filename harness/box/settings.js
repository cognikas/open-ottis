// What the box client sends (docs/phase-2b.md §8; docs/box-spike.md §5): one fixed settings row per
// kind of call, nothing a caller can change. The body is built from the frozen table and checked again
// (assertSafeBody): "medium" effort, chat_template_kwargs and thinking must never reach the box.

export const MODEL = 'local-coder';
export const ANTHROPIC_VERSION = '2023-06-01';

/** @typedef {'loop' | 'loop-fallback' | 'summary'} BoxKind */

/**
 * @typedef {object} KindSettings
 * @property {'none' | 'low'} effort  output_config.effort
 * @property {number} maxTokens
 * @property {Readonly<{temperature: number, top_p: number, top_k: number}> | null} sampling  null: the server's default
 * @property {number} timeoutMs  the whole call, both addresses included
 */

/** @type {Readonly<Record<BoxKind, Readonly<KindSettings>>>} */
export const KINDS = Object.freeze({
  // a loop turn
  loop: Object.freeze({ effort: 'low', maxTokens: 4096, sampling: null, timeoutMs: 90_000 }),
  // when the slot was busy or time is short
  'loop-fallback': Object.freeze({
    effort: 'none',
    maxTokens: 1024,
    sampling: Object.freeze({ temperature: 0.7, top_p: 0.8, top_k: 20 }),
    timeoutMs: 60_000,
  }),
  // catch-up and brief summaries, commitments
  summary: Object.freeze({ effort: 'low', maxTokens: 4096, sampling: null, timeoutMs: 90_000 }),
});

export const BOX_KINDS = Object.freeze(/** @type {BoxKind[]} */ (Object.keys(KINDS)));

/** The only efforts this client sends; "medium" is not one. */
const EFFORTS = new Set(['none', 'low']);

/** A call over this many tokens is refused (docs/box-spike.md §5); the measuring is in client.js. */
export const MAX_PROMPT_TOKENS = 30_000;
/** Bodies longer than this are refused without asking the box. */
export const MAX_BODY_CHARS = 240_000;

const MAX_MESSAGES = 200;
const MAX_TOOLS = 64;
const INPUT_KEYS = new Set(['kind', 'system', 'messages', 'tools']);
const MESSAGE_KEYS = new Set(['role', 'content']);
const TOOL_KEYS = new Set(['name', 'description', 'input_schema']);
const SYSTEM_BLOCK_KEYS = new Set(['type', 'text']);
const BLOCK_TYPES = new Set(['text', 'thinking', 'tool_use', 'tool_result']);
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const BODY_KEYS = new Set(['model', 'max_tokens', 'system', 'messages', 'tools', 'tool_choice', 'output_config', 'temperature', 'top_p', 'top_k']);
/** Field names said back in a refusal only when they look like a field name. */
const FIELD_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]{0,40}$/;

/** @param {unknown} v @returns {v is Record<string, any>} */
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const fieldName = (k) => (FIELD_NAME_RE.test(k) ? k : 'unknown');

/**
 * @param {string} reason
 * @returns {{ ok: false, code: 'invalid-request' | 'too-large', reason: string }}
 */
const refuse = (reason, code = 'invalid-request') => ({ ok: false, code: /** @type {'invalid-request' | 'too-large'} */ (code), reason });

function checkSystem(system) {
  if (system === undefined || typeof system === 'string') return null;
  if (!Array.isArray(system)) return 'system';
  for (const block of system) {
    if (!isPlainObject(block) || block.type !== 'text' || typeof block.text !== 'string') return 'system';
    for (const k of Object.keys(block)) if (!SYSTEM_BLOCK_KEYS.has(k)) return `system-field:${fieldName(k)}`;
  }
  return null;
}

function checkMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return 'messages';
  for (const m of messages) {
    if (!isPlainObject(m)) return 'messages';
    for (const k of Object.keys(m)) if (!MESSAGE_KEYS.has(k)) return `message-field:${fieldName(k)}`;
    if (m.role !== 'user' && m.role !== 'assistant') return 'message-role';
    if (typeof m.content === 'string') continue;
    if (!Array.isArray(m.content) || m.content.length === 0) return 'message-content';
    for (const block of m.content) {
      if (!isPlainObject(block) || !BLOCK_TYPES.has(block.type)) return 'content-block';
    }
  }
  return null;
}

function checkTools(tools) {
  if (tools === undefined) return null;
  if (!Array.isArray(tools) || tools.length > MAX_TOOLS) return 'tools';
  for (const t of tools) {
    if (!isPlainObject(t)) return 'tools';
    for (const k of Object.keys(t)) if (!TOOL_KEYS.has(k)) return `tool-field:${fieldName(k)}`;
    if (!TOOL_NAME_RE.test(t.name ?? '') || typeof t.description !== 'string' || !isPlainObject(t.input_schema)) return 'tool';
  }
  return null;
}

/**
 * The last check before a body leaves: known fields, our model and effort, tool_choice auto or absent.
 * @param {Record<string, unknown>} body
 * @returns {boolean}
 */
export function assertSafeBody(body) {
  if (!isPlainObject(body)) return false;
  for (const k of Object.keys(body)) if (!BODY_KEYS.has(k)) return false;
  if (body.model !== MODEL) return false;
  const oc = body.output_config;
  if (!isPlainObject(oc) || Object.keys(oc).length !== 1 || !EFFORTS.has(oc.effort)) return false;
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    if (!isPlainObject(tc) || Object.keys(tc).length !== 1 || tc.type !== 'auto') return false;
    if (!Array.isArray(body.tools) || body.tools.length === 0) return false;
  }
  return true;
}

/**
 * @typedef {object} BuiltRequest
 * @property {true} ok
 * @property {BoxKind} kind
 * @property {Readonly<KindSettings>} settings
 * @property {Record<string, unknown>} body
 * @property {string} text  the body as sent
 */

/**
 * Builds the body for one call, or refuses it. Refusals name the field (when it looks like one), never a value.
 * @param {unknown} input
 * @returns {BuiltRequest | { ok: false, code: 'invalid-request' | 'too-large', reason: string }}
 */
export function buildRequest(input) {
  if (!isPlainObject(input)) return refuse('input');
  const fields = input;
  for (const k of Object.keys(fields)) {
    if (!INPUT_KEYS.has(k)) return refuse(`field-not-allowed:${fieldName(k)}`);
  }
  const kind = fields.kind;
  if (typeof kind !== 'string' || !Object.hasOwn(KINDS, kind)) return refuse('kind');
  const settings = KINDS[/** @type {BoxKind} */ (kind)];
  const problem = checkSystem(fields.system) ?? checkMessages(fields.messages) ?? checkTools(fields.tools);
  if (problem) return refuse(problem);

  const tools = /** @type {unknown[] | undefined} */ (fields.tools);
  /** @type {Record<string, unknown>} */
  const body = { model: MODEL, max_tokens: settings.maxTokens };
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = { type: 'auto' };
  }
  if (fields.system !== undefined) body.system = fields.system;
  body.messages = fields.messages;
  body.output_config = { effort: settings.effort };
  if (settings.sampling) Object.assign(body, settings.sampling);
  if (!assertSafeBody(body)) return refuse('unsafe-body');

  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    return refuse('not-json');
  }
  if (text.length > MAX_BODY_CHARS) return refuse('chars', 'too-large');
  return { ok: true, kind: /** @type {BoxKind} */ (kind), settings, body, text };
}

/**
 * The body for POST /v1/messages/count_tokens.
 * @param {Record<string, unknown>} body
 */
export function countBody(body) {
  /** @type {Record<string, unknown>} */
  const out = { model: MODEL };
  if (body.tools !== undefined) out.tools = body.tools;
  if (body.system !== undefined) out.system = body.system;
  out.messages = body.messages;
  return out;
}
