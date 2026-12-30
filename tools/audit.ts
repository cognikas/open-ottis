// The tools' audit (docs/phase-2b.md §3, §5.8): ottistools_audit, append-only (insert only), TTL 180 days.
// NEVER MESSAGE TEXT: entries are built from ids, codes and hashes and validated against a closed schema before they are written.
// Entry types: tool.call, token.use, token.denied, token.denied.summary, alert.raised (once-only marker),
// event.refused, event.lease-expired, action.redecided, action.hold-expired, approval.expired, session.call.
import { createHmac } from 'node:crypto';
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import { canonicalJson, CHAT_OR_PANEL, CHAT_OR_SESSION, MSG, TOOL_NAMES } from './defs/index.ts';
import { toolsAjv, errorLine } from './defs/validate.ts';
import { TOOL_ERROR_CODES } from './errors.ts';
import type { ToolResult } from './errors.ts';

export const AUDIT_COLLECTION: string = list.tools.audit;

/** An event id. */
export const EVENT_ID = '^evt:[0-9]{8}-[a-z0-9]{10}$';
/** A tool_use id as the box writes it, or a client's toolu_ form. */
export const TOOL_USE_ID = '^[A-Za-z0-9_-]{1,100}$';
/** A Better Auth record id. */
export const TOKEN_ID = '^[A-Za-z0-9_-]{1,64}$';
const HEX64 = '^[0-9a-f]{64}$';
export const RULE_ID = '^rule:[a-z0-9]+([.-][a-z0-9]+)*$';
/** A question or approval id. */
export const QUESTION_ID = '^q:[0-9a-f]{20}$';
/** A route's id (route:<chat>--<session>), as an inbox item names it. */
export const ROUTE_ID = '^route:[a-z0-9]+(-[a-z0-9]+)*--[a-z0-9]+(-[a-z0-9]+)*$';
const APPROVAL_ID = '^apr:[0-9a-f]{20}$';
const SLUG = '^[a-z]+(-[a-z]+)*$';
const TRUST = ['carlos-session', 'carlos-whatsapp', 'internal-session', 'allowlisted-person', 'external'];
const ACTOR_ID = '^[a-z]+:[a-z0-9]+(-[a-z0-9]+)*$';

export const CALL_STEPS = Object.freeze(['token', 'envelope', 'event', 'schema', 'policy', 'handler'] as const);
export type CallStep = (typeof CALL_STEPS)[number];

export const DENIALS = Object.freeze(['malformed', 'unknown', 'revoked', 'expired', 'owner', 'scope', 'binding', 'rate-limited'] as const);
export type Denial = (typeof DENIALS)[number];

/** A call's outcome; drafted: shadow mode, its send was drafted, not sent. */
export const OUTCOMES = Object.freeze(['ok', 'error', 'drafted'] as const);
export type AuditOutcome = (typeof OUTCOMES)[number];

/** The outcome of a handler's result, for the audit. */
export const auditOutcome = (result: ToolResult, audit?: { drafted?: boolean } | null): AuditOutcome => (result.is_error ? 'error' : audit?.drafted ? 'drafted' : 'ok');

const str = (pattern: string, maxLength = 120) => ({ type: 'string', maxLength, pattern });
const nullable = (schema: object) => ({ anyOf: [{ type: 'null' }, schema] });
const caller = {
  type: 'object',
  additionalProperties: false,
  required: ['tokenId', 'kind'],
  properties: { tokenId: str(TOKEN_ID, 64), kind: { enum: ['loop', 'session'] } },
};

const SCHEMAS = {
  'tool.call': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId', 'toolUseId', 'tool', 'caller', 'actor', 'verdict', 'ruleId', 'obligations', 'outcome', 'error', 'step', 'replay', 'targetChatId', 'messageIds', 'inputHash'],
    properties: {
      at: {},
      type: { const: 'tool.call' },
      eventId: nullable(str(EVENT_ID, 30)),
      toolUseId: nullable(str(TOOL_USE_ID, 100)),
      tool: nullable({ enum: [...TOOL_NAMES] }),
      caller,
      actor: nullable({
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'id', 'trust'],
        properties: { kind: str(SLUG, 40), id: nullable(str(ACTOR_ID, 120)), trust: { enum: TRUST } },
      }),
      verdict: nullable({ enum: ['allow', 'deny', 'ask'] }),
      ruleId: nullable(str(RULE_ID, 120)),
      obligations: { type: 'array', maxItems: 10, items: str(SLUG, 40) },
      outcome: { enum: [...OUTCOMES] },
      error: nullable({ enum: [...TOOL_ERROR_CODES, 'bad-request'] }),
      step: { enum: CALL_STEPS.filter((s) => s !== 'token') },
      // A repeated (event_id, tool_use_id) answered with its first result.
      replay: { type: 'boolean' },
      targetChatId: nullable({ anyOf: [str(CHAT_OR_PANEL), str(CHAT_OR_SESSION)] }),
      messageIds: { type: 'array', maxItems: 4, items: str(MSG, 40) },
      inputHash: nullable(str(HEX64, 64)),
    },
  },
  'token.use': {
    type: 'object',
    additionalProperties: false,
    required: ['_id', 'at', 'type', 'caller', 'scope'],
    properties: {
      _id: str(`^token\\.use:[A-Za-z0-9_-]{1,64}:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00\\.000Z$`, 120),
      at: {},
      type: { const: 'token.use' },
      caller,
      scope: { enum: ['tools:loop', 'tools:ask-carlos', 'tools:relay'] },
    },
  },
  'token.denied': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'reason', 'route'],
    properties: {
      at: {},
      type: { const: 'token.denied' },
      reason: { enum: [...DENIALS] },
      why: str(SLUG, 40),
      route: str('^[a-z]+(\\.[a-z-]+)*$', 60),
      caller,
    },
  },
  'token.denied.summary': {
    type: 'object',
    additionalProperties: false,
    required: ['_id', 'at', 'type', 'total', 'counts'],
    properties: {
      _id: str(`^token\\.denied\\.summary:[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00\\.000Z$`, 80),
      at: {},
      type: { const: 'token.denied.summary' },
      total: { type: 'integer', minimum: 1 },
      counts: {
        type: 'object',
        additionalProperties: false,
        minProperties: 1,
        properties: Object.fromEntries(DENIALS.map((d) => [d, { type: 'integer', minimum: 1 }])),
      },
    },
  },
  'alert.raised': {
    type: 'object',
    additionalProperties: false,
    required: ['_id', 'at', 'type', 'alert', 'caller'],
    properties: {
      _id: str('^alert:[a-z]+(\\.[a-z-]+)+:[A-Za-z0-9_-]{1,64}$', 120),
      at: {},
      type: { const: 'alert.raised' },
      alert: { enum: ['token.loop-expiring'] },
      caller,
    },
  },
  'event.refused': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId', 'code', 'where'],
    properties: {
      at: {},
      type: { const: 'event.refused' },
      eventId: str(EVENT_ID, 30),
      code: { enum: ['refused-insert', 'intake-error', 'unconfirmed'] },
      // insert: an unsealed event replaced (tools/events/insert.ts).
      where: { enum: ['insert', 'intake', 'take', 'lease', 'model-call', 'done', 'call'] },
    },
  },
  'event.lease-expired': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId'],
    properties: {
      at: {},
      type: { const: 'event.lease-expired' },
      eventId: str(EVENT_ID, 30),
      // The token that held the lease.
      caller,
    },
  },
  'action.redecided': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId', 'toolUseId', 'by', 'verdict', 'ruleId', 'outcome', 'error', 'messageIds'],
    properties: {
      at: {},
      type: { const: 'action.redecided' },
      // The action: the event it was proposed under, and its call.
      eventId: str(EVENT_ID, 30),
      toolUseId: str(TOOL_USE_ID, 100),
      by: { enum: ['question', 'approval', 'release'] },
      // The question or approval it was decided again for (none for a release).
      refId: nullable({ anyOf: [str(QUESTION_ID, 30), str(APPROVAL_ID, 30)] }),
      // The owner's event whose answer it was.
      answerEventId: nullable(str(EVENT_ID, 30)),
      actor: nullable({
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'id', 'trust'],
        properties: { kind: str(SLUG, 40), id: nullable(str(ACTOR_ID, 120)), trust: { enum: TRUST } },
      }),
      verdict: nullable({ enum: ['allow', 'deny', 'ask'] }),
      ruleId: nullable(str(RULE_ID, 120)),
      outcome: { enum: [...OUTCOMES] },
      error: nullable({ enum: [...TOOL_ERROR_CODES] }),
      targetChatId: nullable({ anyOf: [str(CHAT_OR_PANEL), str(CHAT_OR_SESSION)] }),
      messageIds: { type: 'array', maxItems: 4, items: str(MSG, 40) },
    },
  },
  // The owner's bare no to the question about a session's post: the post ends, nothing is sent.
  'action.rejected': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId', 'toolUseId', 'by', 'refId', 'answerEventId', 'actor'],
    properties: {
      at: {},
      type: { const: 'action.rejected' },
      // The action: the event it was proposed under, and its call.
      eventId: str(EVENT_ID, 30),
      toolUseId: str(TOOL_USE_ID, 100),
      by: { const: 'question' },
      // The question it answered, and the owner's event whose "no" it was.
      refId: str(QUESTION_ID, 30),
      answerEventId: str(EVENT_ID, 30),
      actor: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'id', 'trust'],
        properties: { kind: str(SLUG, 40), id: nullable(str(ACTOR_ID, 120)), trust: { enum: TRUST } },
      },
    },
  },
  'action.hold-expired': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'eventId', 'toolUseId', 'targetChatId'],
    properties: {
      at: {},
      type: { const: 'action.hold-expired' },
      eventId: str(EVENT_ID, 30),
      toolUseId: str(TOOL_USE_ID, 100),
      targetChatId: nullable({ anyOf: [str(CHAT_OR_PANEL), str(CHAT_OR_SESSION)] }),
    },
  },
  'approval.expired': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'approvalId', 'eventId', 'toolUseId'],
    properties: {
      at: {},
      type: { const: 'approval.expired' },
      approvalId: str(APPROVAL_ID, 30),
      // The action it was for.
      eventId: str(EVENT_ID, 30),
      toolUseId: str(TOOL_USE_ID, 100),
    },
  },
  // The session API (tools/session/routes.ts).
  'session.call': {
    type: 'object',
    additionalProperties: false,
    required: ['at', 'type', 'request', 'caller', 'sessionId', 'eventId', 'status', 'error', 'inputHash'],
    properties: {
      at: {},
      type: { const: 'session.call' },
      request: { enum: ['ask-carlos', 'post', 'post-file', 'media', 'post-status'] },
      caller,
      sessionId: str('^session:[a-z0-9]+(-[a-z0-9]+)*$', 100),
      // The request's session-request event (none for a media download or a refused request; for a post's status, the request id).
      eventId: nullable(str(EVENT_ID, 30)),
      // The HTTP status answered, and the answer's error code (none on success).
      status: { type: 'integer', minimum: 200, maximum: 599 },
      error: nullable(str(SLUG, 40)),
      // What the engine decided for a post; the question asked.
      verdict: nullable({ enum: ['allow', 'deny', 'ask'] }),
      ruleId: nullable(str(RULE_ID, 120)),
      questionId: nullable(str(QUESTION_ID, 30)),
      targetChatId: nullable(str(CHAT_OR_PANEL)),
      messageIds: { type: 'array', maxItems: 4, items: str(MSG, 40) },
      // Optional, shadow mode only: the post or question was drafted, not sent.
      outcome: { const: 'drafted' },
      // A file posted or downloaded: the store's id only.
      mediaId: nullable(str('^media:[0-9a-f]{24}$', 30)),
      inputHash: nullable(str(HEX64, 64)),
    },
  },
} as const;

export type AuditType = keyof typeof SCHEMAS;
export type AuditEntry = { type: AuditType; at: Date } & Record<string, unknown>;

const ajv = toolsAjv();
const VALIDATORS = Object.fromEntries(Object.entries(SCHEMAS).map(([type, schema]) => [type, ajv.compile(schema)]));

/** Null when the entry may be written; else why not (a path and a rule, never a value). */
export function auditRefusal(entry: AuditEntry): string | null {
  const validate = VALIDATORS[entry.type];
  if (!validate) return 'unknown audit type';
  if (!(entry.at instanceof Date) || Number.isNaN(entry.at.getTime())) return '/at must be a date';
  return validate(entry) ? null : errorLine(validate.errors);
}

/** The shortest input-hash key. */
export const MIN_HASH_KEY_LENGTH = 32;

/** HMAC-SHA-256 of the input's key-sorted JSON (§5.8) with the service's key: the audit keeps this, never the input. Keyed so a short input cannot be found by hashing guesses. Throws on a missing or short key; null when there is no input or it is not JSON. */
export function inputHash(input: unknown, key: string): string | null {
  if (typeof key !== 'string' || key.length < MIN_HASH_KEY_LENGTH) throw new TypeError(`inputHash: a key of at least ${MIN_HASH_KEY_LENGTH} characters is required`);
  if (input === undefined) return null;
  let json: string;
  try {
    json = canonicalJson(input);
  } catch {
    return null;
  }
  return createHmac('sha256', key).update(json, 'utf8').digest('hex');
}

export type AuditResult = 'written' | 'duplicate' | 'refused' | 'failed';
export type AuditWriter = (entry: AuditEntry) => Promise<AuditResult>;

/**
 * Writes audit entries (insert only). An entry its schema refuses is not written (a bug, reported
 * on stderr by type). A duplicate fixed _id is 'duplicate' (already recorded). Never throws.
 */
export function auditWriter(db: () => Db): AuditWriter {
  return async (entry) => {
    const why = auditRefusal(entry);
    if (why) {
      console.error(`ottis-tools: audit entry ${entry.type} refused by its schema`);
      return 'refused';
    }
    try {
      await db().collection(AUDIT_COLLECTION).insertOne({ ...entry } as never);
      return 'written';
    } catch (err) {
      if ((err as { code?: unknown }).code === 11000) return 'duplicate';
      console.error(`ottis-tools: audit entry ${entry.type} not recorded (${err instanceof Error ? err.name : 'unknown'})`);
      return 'failed';
    }
  };
}
