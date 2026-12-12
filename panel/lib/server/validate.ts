// Input validation (A05): every server action and the WebSocket validate with these ajv schemas
// first; typed, length-capped strings and no extra keys keep Mongo operators out.
import Ajv from 'ajv';
import type { ValidateFunction } from 'ajv';
import { TOKEN_KINDS } from 'ottis/auth/tokens';
import type { TokenKind } from 'ottis/auth/tokens';

/** Token kinds and the longest lifetime of any, from the core (planToken checks each kind's own). */
export const TOKEN_CREATE_KINDS = Object.freeze(Object.keys(TOKEN_KINDS) as TokenKind[]);
export const TOKEN_CREATE_MAX_DAYS = Math.max(...TOKEN_CREATE_KINDS.map((k) => TOKEN_KINDS[k].maxDays));

const ajv = new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false });

// An id as the model writes it, or as the panel shows it when it carries a number (mask.ts, maskId).
const ID = (prefix: string) => ({
  type: 'string',
  maxLength: 120,
  pattern: `^${prefix}:(?:[a-z0-9]+(?:-[a-z0-9]+)*|[a-z0-9•-]*•••[0-9]{0,3}[a-z0-9•-]*~[0-9a-f]{8})$`,
});
const OBJECT_ID = { type: 'string', pattern: '^[a-f0-9]{24}$' };
const BOOL = { type: 'boolean' };
const ISO_TIME = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]{3})?)?Z$';

export const MAX_TESTER_TEXT = 500;
export const POLICY_COLLECTION_NAMES = ['chats', 'persons', 'sessions', 'routes', 'rules', 'grants', 'relays', 'settings'] as const;
/** Any policy document id as a caller may give it (masked ids hold "•" and "~"): no spaces, no "$". */
const POLICY_DOC_ID = { type: 'string', minLength: 3, maxLength: 200, pattern: '^[a-z]+:[^\\s$]+$' };
const PROPOSAL_ID = { type: 'string', pattern: '^proposal:[0-9]{8}-[a-z0-9]{10}$' };
/** The tools' approval ids (tools/handlers/ask.ts, approvalIdFor). */
const TOOL_APPROVAL_ID = { type: 'string', pattern: '^apr:[0-9a-f]{20}$' };
const PAGE = {
  limit: { type: 'integer', minimum: 1, maximum: 100 },
  offset: { type: 'integer', minimum: 0, maximum: 10000 },
};

const schemas = {
  engineAsk: {
    type: 'object',
    additionalProperties: false,
    required: ['action', 'actor'],
    properties: {
      action: { enum: ['wake', 'deliver', 'relay', 'send', 'change-config', 'wa-admin'] },
      actor: {
        anyOf: [
          { enum: ['special:carlos-session', 'special:system', 'special:file', 'special:unknown'] },
          ID('person'),
          ID('session'),
        ],
      },
      forwarded: BOOL,
      chat: ID('chat'),
      session: ID('session'),
      configKind: { enum: ['chat', 'person', 'session', 'route', 'rule', 'grant', 'relay', 'settings'] },
      messageKind: { enum: ['text', 'captioned-image', 'media'] },
      text: { type: 'string', maxLength: MAX_TESTER_TEXT },
      mentionsOttis: BOOL,
      quotesOttis: BOOL,
      followUp: BOOL,
      fromMe: BOOL,
      paused: BOOL,
      online: BOOL,
      ottisRunning: BOOL,
      carlosActiveInSession: BOOL,
      replyToAddressed: BOOL,
      hasSecrets: BOOL,
      urgent: BOOL,
      contentKind: { enum: ['text', 'file', 'media'] },
      rateLimited: { enum: ['none', 'per-chat', 'per-sender', 'global'] },
      triageVerdict: { enum: ['none', 'wake', 'skip'] },
      at: { type: 'string', maxLength: 30, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}(:[0-9]{2}(\\.[0-9]{3})?)?Z$' },
    },
  },
  tokenCreate: {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'purpose', 'scopes', 'expiresInDays'],
    properties: {
      kind: { enum: [...TOKEN_CREATE_KINDS] },
      purpose: { type: 'string', minLength: 3, maxLength: 60, pattern: '^[\\p{L}\\p{N}][\\p{L}\\p{N} .,:()/_-]*$' },
      scopes: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: { type: 'string', maxLength: 40, pattern: '^[a-z]+:[a-z-]+$' } },
      expiresInDays: { type: 'integer', minimum: 1, maximum: TOKEN_CREATE_MAX_DAYS },
      // planToken refuses it on any other kind.
      sessionId: { type: 'string', maxLength: 120, pattern: '^session:[a-z0-9]+(-[a-z0-9]+)*$' },
    },
  },
  tokenId: {
    type: 'object',
    additionalProperties: false,
    required: ['tokenId'],
    properties: { tokenId: OBJECT_ID },
  },
  killSwitch: {
    type: 'object',
    additionalProperties: false,
    required: ['confirm'],
    properties: { confirm: { const: 'REVOKE ALL AGENT TOKENS' } },
  },
  enrollStart: {
    type: 'object',
    additionalProperties: false,
    required: ['password'],
    properties: { password: { type: 'string', minLength: 1, maxLength: 128 } },
  },
  stepUp: {
    type: 'object',
    additionalProperties: false,
    required: ['code'],
    properties: { code: { type: 'string', pattern: '^[0-9]{6}$' } },
  },
  userCreate: {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'email', 'role', 'password'],
    properties: {
      name: { type: 'string', minLength: 1, maxLength: 80 },
      email: { type: 'string', minLength: 3, maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
      role: { enum: ['admin', 'superadmin'] },
      // At least 14 characters, no composition rules (A07); 128 caps the hashing work.
      password: { type: 'string', minLength: 14, maxLength: 128 },
    },
  },
  userTarget: {
    type: 'object',
    additionalProperties: false,
    required: ['userId'],
    properties: { userId: OBJECT_ID },
  },
  userRole: {
    type: 'object',
    additionalProperties: false,
    required: ['userId', 'role'],
    properties: { userId: OBJECT_ID, role: { enum: ['admin', 'superadmin'] } },
  },
  reveal: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'field', 'index'],
    properties: {
      id: { anyOf: [ID('person'), ID('chat'), { const: 'settings:main' }] },
      field: { enum: ['phones', 'waIds', 'ottis.phone', 'ottis.waIds'] },
      index: { type: 'integer', minimum: 0, maximum: 50 },
    },
  },
  wsAuth: {
    type: 'object',
    additionalProperties: false,
    required: ['type', 'token'],
    properties: { type: { const: 'auth' }, token: { type: 'string', minLength: 1, maxLength: 200 } },
  },
  wsPing: {
    type: 'object',
    additionalProperties: false,
    required: ['type'],
    properties: { type: { const: 'ping' } },
  },
  // A proposal; the change's inner shape is checked by the core (policy/proposals.js).
  proposalCreate: {
    type: 'object',
    additionalProperties: false,
    required: ['op', 'collection', 'docId', 'change', 'reason'],
    properties: {
      op: { enum: ['create', 'update'] },
      collection: { enum: POLICY_COLLECTION_NAMES },
      docId: POLICY_DOC_ID,
      change: { type: 'object', minProperties: 1, maxProperties: 2, propertyNames: { enum: ['doc', 'set', 'unset'] } },
      base: { anyOf: [{ type: 'string', maxLength: 30, pattern: ISO_TIME }, { type: 'null' }] },
      reason: { type: 'string', minLength: 1, maxLength: 1000 },
    },
  },
  proposalId: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: PROPOSAL_ID },
  },
  // Approve or apply again: the proposal and the TOTP code entered for this approval.
  proposalDecision: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'code'],
    properties: { id: PROPOSAL_ID, code: { type: 'string', pattern: '^[0-9]{6}$' } },
  },
  policyPath: {
    type: 'object',
    additionalProperties: false,
    required: ['collection'],
    properties: { collection: { enum: POLICY_COLLECTION_NAMES }, id: POLICY_DOC_ID },
  },
  apiPage: {
    type: 'object',
    additionalProperties: false,
    properties: PAGE,
  },
  apiProposalQuery: {
    type: 'object',
    additionalProperties: false,
    properties: { ...PAGE, status: { enum: ['pending', 'approved', 'applied', 'refused', 'rejected', 'expired', 'withdrawn'] } },
  },
  // Tool approvals, a talk line, the Stop switch (docs/phase-2b.md §7).
  toolApprovalId: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: { id: TOOL_APPROVAL_ID },
  },
  toolApprovalDecision: {
    type: 'object',
    additionalProperties: false,
    required: ['id', 'code'],
    properties: { id: TOOL_APPROVAL_ID, code: { type: 'string', pattern: '^[0-9]{6}$' } },
  },
  talkSend: {
    type: 'object',
    additionalProperties: false,
    required: ['text'],
    properties: { text: { type: 'string', minLength: 1, maxLength: 4000 } },
  },
  stopSwitch: {
    type: 'object',
    additionalProperties: false,
    required: ['running'],
    properties: { running: BOOL },
  },
} as const;

export type SchemaName = keyof typeof schemas;
const compiled = Object.fromEntries(
  Object.entries(schemas).map(([name, schema]) => [name, ajv.compile(schema)]),
) as Record<SchemaName, ValidateFunction>;

export interface EngineAskInput {
  action: 'wake' | 'deliver' | 'relay' | 'send' | 'change-config' | 'wa-admin';
  actor: string;
  forwarded?: boolean;
  chat?: string;
  session?: string;
  configKind?: string;
  messageKind?: 'text' | 'captioned-image' | 'media';
  text?: string;
  mentionsOttis?: boolean;
  quotesOttis?: boolean;
  followUp?: boolean;
  fromMe?: boolean;
  paused?: boolean;
  online?: boolean;
  ottisRunning?: boolean;
  carlosActiveInSession?: boolean;
  replyToAddressed?: boolean;
  hasSecrets?: boolean;
  urgent?: boolean;
  contentKind?: 'text' | 'file' | 'media';
  rateLimited?: 'none' | 'per-chat' | 'per-sender' | 'global';
  triageVerdict?: 'none' | 'wake' | 'skip';
  at?: string;
}
export interface TokenCreateInput { kind: TokenKind; purpose: string; scopes: string[]; expiresInDays: number; sessionId?: string }
export interface UserCreateInput { name: string; email: string; role: 'admin' | 'superadmin'; password: string }
export interface RevealInput { id: string; field: 'phones' | 'waIds' | 'ottis.phone' | 'ottis.waIds'; index: number }
export type PolicyCollectionName = (typeof POLICY_COLLECTION_NAMES)[number];
export interface ProposalCreateInput {
  op: 'create' | 'update';
  collection: PolicyCollectionName;
  docId: string;
  change: { doc: Record<string, unknown> } | { set?: Record<string, unknown>; unset?: string[] };
  base?: string | null;
  reason: string;
}
export interface ApiPage { limit?: number; offset?: number }

export interface Inputs {
  engineAsk: EngineAskInput;
  tokenCreate: TokenCreateInput;
  tokenId: { tokenId: string };
  killSwitch: { confirm: 'REVOKE ALL AGENT TOKENS' };
  enrollStart: { password: string };
  stepUp: { code: string };
  userCreate: UserCreateInput;
  userTarget: { userId: string };
  userRole: { userId: string; role: 'admin' | 'superadmin' };
  reveal: RevealInput;
  wsAuth: { type: 'auth'; token: string };
  wsPing: { type: 'ping' };
  proposalCreate: ProposalCreateInput;
  proposalId: { id: string };
  proposalDecision: { id: string; code: string };
  policyPath: { collection: PolicyCollectionName; id?: string };
  apiPage: ApiPage;
  apiProposalQuery: ApiPage & { status?: 'pending' | 'approved' | 'applied' | 'refused' | 'rejected' | 'expired' | 'withdrawn' };
  toolApprovalId: { id: string };
  toolApprovalDecision: { id: string; code: string };
  talkSend: { text: string };
  stopSwitch: { running: boolean };
}

export class InvalidInput extends Error {
  readonly schema: SchemaName;
  constructor(schema: SchemaName) {
    super(`invalid input (${schema})`);
    this.name = 'InvalidInput';
    this.schema = schema;
  }
}

/** True when `value` matches the schema. */
export function isValid<K extends SchemaName>(name: K, value: unknown): value is Inputs[K] {
  return compiled[name](value) === true;
}

/** The value, typed, or InvalidInput (the message never echoes the value). */
export function parse<K extends SchemaName>(name: K, value: unknown): Inputs[K] {
  if (!isValid(name, value)) throw new InvalidInput(name);
  return value;
}

/** FormData -> plain object: strings as-is, "on"/"true"/"false" for checkboxes, repeated keys as arrays. */
export function formToObject(form: FormData, opts: { booleans?: readonly string[]; integers?: readonly string[]; arrays?: readonly string[] } = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const booleans = new Set(opts.booleans ?? []);
  const integers = new Set(opts.integers ?? []);
  const arrays = new Set(opts.arrays ?? []);
  for (const key of booleans) out[key] = false;
  for (const key of arrays) out[key] = [];
  for (const [key, raw] of form.entries()) {
    if (key.startsWith('$ACTION')) continue;
    if (typeof raw !== 'string') {
      out[key] = raw;
      continue;
    }
    if (booleans.has(key)) out[key] = raw === 'on' || raw === 'true';
    else if (integers.has(key)) out[key] = /^-?[0-9]{1,9}$/.test(raw) ? Number(raw) : raw;
    else if (arrays.has(key)) (out[key] as unknown[]).push(raw);
    else if (raw !== '') out[key] = raw;
  }
  return out;
}
