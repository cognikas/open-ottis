// The model tools (docs/phase-2b.md §5.1, §5.6): one ordered, frozen list of {name, description, input_schema} in the Anthropic tool format.
// GET /tools/v1/definitions serves it as JSON bytes computed once here, with an ETag that tests/tools/defs.test.js pins.
// The bytes keep the order written here: no key and no array is ever sorted.
// Schemas stay plain JSON Schema; the refusal of hidden characters is added by the validator, not served.
import { createHash } from 'node:crypto';

// --- Id patterns (5.1) ---------------------------------------------------------------------------

// The two halves of CHAT, also exported alone for the code that tells them apart.
const DIRECTORY_CHAT_BODY = 'chat:[a-z0-9]+(-[a-z0-9]+)*';
const CHAT_REF_BODY = 'ref:[a-z0-9]{12}';
/** A directory chat id. */
export const DIRECTORY_CHAT = `^${DIRECTORY_CHAT_BODY}$`;
/** A ref: handle from list_chats (valid for one event). */
export const CHAT_REF = `^${CHAT_REF_BODY}$`;
/** A chat: a directory id, or a ref: handle from list_chats (valid for one event). */
export const CHAT = `^(${DIRECTORY_CHAT_BODY}|${CHAT_REF_BODY})$`;
/** A message: the stanza key (messageKey() in rules/gate.js), never the serialized id. */
export const MSG = '^[0-9A-F]{12,40}$';
/** A Claude session. */
export const SESSION = '^session:[a-z0-9]+(-[a-z0-9]+)*$';
/** A chat, or the panel's talk thread (send_message under a carlos-session event). */
export const CHAT_OR_PANEL = '^(chat:[a-z0-9]+(-[a-z0-9]+)*|ref:[a-z0-9]{12}|panel)$';
/** A relay's target: a chat or a session. */
export const CHAT_OR_SESSION = '^(chat:[a-z0-9]+(-[a-z0-9]+)*|ref:[a-z0-9]{12}|session:[a-z0-9]+(-[a-z0-9]+)*)$';
/** A pending item and a reminder (the shapes of migration 0007). */
export const PENDING = '^pend:[A-Za-z0-9_-]{1,64}$';
export const REMINDER = '^rem:[A-Za-z0-9_-]{1,64}$';
/** A time, ISO 8601 with an explicit offset (`Z` or `±HH:MM`); a time with no offset is refused. */
export const ISO_TIME =
  '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]{1,3})?)?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$';
/** A local date. */
export const DATE = '^[0-9]{4}-[0-9]{2}-[0-9]{2}$';

const ID_MAX = 120;

// --- Schema pieces -------------------------------------------------------------------------------

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Schema = { [k: string]: Json };

const id = (pattern: string): Schema => ({ type: 'string', maxLength: ID_MAX, pattern });
const text = (minLength: number, maxLength: number): Schema => ({ type: 'string', minLength, maxLength });
// `default` is documentation only: the validator never applies it (useDefaults: false); a handler applies it.
const int = (minimum: number, maximum: number, dflt: number): Schema => ({ type: 'integer', minimum, maximum, default: dflt });
const bool: Schema = { type: 'boolean' };
const object = (properties: Record<string, Schema>, required: string[], extra: Schema = {}): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
  ...extra,
});

// --- The tools (5.6), in the table's order ---------------------------------------------------------

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Readonly<Schema>;
}

const LIST = [
  {
    name: 'get_history',
    description:
      "Reads the latest messages of one chat, oldest first: sender, local time, text and quoted text. Use it when you need earlier messages to answer the event. Do not use it to summarize chats for Carlos (use catch_up). You may read the event's own chat; other chats only when the event is from Carlos. chat_id: chat:… or ref:… from list_chats. limit: 1–50, default 20. before_id: a message id, to read older messages. include_ids: true only when you need ids to relay or quote.",
    input_schema: object({ chat_id: id(CHAT), limit: int(1, 50, 20), before_id: id(MSG), include_ids: bool }, ['chat_id']),
  },
  {
    name: 'list_chats',
    description:
      'Lists recent chats by last activity: id, name, type and last time, never their messages. Use it only when Carlos asks about a chat you cannot find among the contacts. Do not use it to read messages (use get_history). limit: 1–50, default 20.',
    input_schema: object({ limit: int(1, 50, 20) }, []),
  },
  {
    name: 'catch_up',
    description:
      'Sends Carlos a summary of what is new in his chats since a time. The tool writes and delivers the summary itself and tells you how many chats it covered; you never see it. Use it only when Carlos asks what he missed. Do not write a summary with send_message, and never pass one to anyone else. since: ISO time (UTC), at most 7 days back. chat_ids: optional, up to 10 chats.',
    input_schema: object(
      { since: { type: 'string', maxLength: 30, pattern: ISO_TIME }, chat_ids: { type: 'array', minItems: 1, maxItems: 10, uniqueItems: true, items: id(CHAT) } },
      ['since'],
    ),
  },
  {
    name: 'brief',
    description:
      'Sends Carlos his brief for a date: open pending items, reminders due, possible commitments found in chats, and what is new. The tool writes and delivers it; you get a receipt. Use it for the morning brief event or when Carlos asks for his brief. For one chat use catch_up. date: YYYY-MM-DD, local date.',
    input_schema: object({ date: { type: 'string', maxLength: 10, pattern: DATE } }, ['date']),
  },
  {
    name: 'send_message',
    description:
      "Sends one text message to one chat. Use it to answer the chat the event came from, or, when the event is from Carlos, a chat he named or his own chat. Any other recipient is refused: call ask_carlos instead. Do not use it to pass on someone's message (use relay), to tell Carlos about a request (use ask_carlos or add_pending), or to summarize (use catch_up). chat_id: chat:…, ref:… from list_chats, or panel when the event came from the panel. text: in the chat's language, at most 4000 characters. reply_to_id: optional, a message id from this chat to quote. urgent: true only when Carlos says it cannot wait for the morning.",
    input_schema: object({ chat_id: id(CHAT_OR_PANEL), text: text(1, 4000), reply_to_id: id(MSG), urgent: bool }, ['chat_id', 'text']),
  },
  {
    name: 'relay',
    description:
      'Passes one stored message on, exactly as written, to another chat or to a Claude session. Use it when Carlos asks you to pass a message on, or for a standing route to a session. Do not use it to answer the person who wrote (use send_message), and never relay to the same chat. Without Carlos\'s order or a route, Carlos is asked first. from_chat: the chat the message is in. message_id: an id from the event or get_history. to: chat:… or session:….',
    input_schema: object({ from_chat: id(CHAT), message_id: id(MSG), to: id(CHAT_OR_SESSION) }, ['from_chat', 'message_id', 'to']),
  },
  {
    name: 'ask_carlos',
    description:
      'Asks Carlos a question; his answer comes back as a new event. The message that woke you is attached by the tool, so do not copy it. Use it before money, commitments, unknown senders, sharing contacts, or any send you are not sure of. Do not use it when nothing needs Carlos (use no_action), or for a request he only needs to know about (use add_pending). question: one short question, in English. options: up to 4 short answers. target_chat_id: the chat you would send to if he says yes, when it is not the event\'s chat.',
    input_schema: object(
      { question: text(1, 600), options: { type: 'array', minItems: 1, maxItems: 4, uniqueItems: true, items: text(1, 60) }, target_chat_id: id(CHAT) },
      ['question'],
    ),
  },
  {
    name: 'add_pending',
    description:
      "Adds a request only Carlos can handle to his pending list, with the person's own reason; he sees it in his brief. Use it when someone asks for Carlos and nothing needs his answer now. Do not use it when you cannot reply without his answer (use ask_carlos). summary: what is asked, in English. reason_quote: the person's reason, copied exactly from their message.",
    input_schema: object({ summary: text(1, 300), reason_quote: text(10, 500) }, ['summary', 'reason_quote']),
  },
  {
    name: 'update_pending',
    description:
      "Adds the person's reason to a pending item, or closes it. Close only when Carlos says it is done. pending_id: pend:… from the event or brief. reason_quote: copied exactly. closed_because: a short note.",
    // At least two fields: the id, and a reason or a close (or both).
    input_schema: object({ pending_id: id(PENDING), reason_quote: text(10, 500), closed_because: text(1, 300) }, ['pending_id'], { minProperties: 2 }),
  },
  {
    name: 'set_reminder',
    description:
      'Sets a follow-up in the chat of the event, one per topic. Use it only when the person or Carlos asked to be reminded, or when you promised to get back to them; never otherwise. It never fires in quiet hours: it moves to 08:00 local time. topic: a few words; the same topic in the same chat replaces the old one. due_at: ISO time (UTC), within 30 days. note: what to follow up, in English.',
    input_schema: object({ topic: text(1, 60), due_at: { type: 'string', maxLength: 30, pattern: ISO_TIME }, note: text(1, 300) }, ['topic', 'due_at', 'note']),
  },
  {
    name: 'cancel_reminder',
    description: 'Cancels a reminder that is no longer needed. reminder_id: rem:… from the event or brief.',
    input_schema: object({ reminder_id: id(REMINDER) }, ['reminder_id']),
  },
  {
    name: 'no_action',
    description:
      'Ends the event without doing anything. Use it when nothing needs an answer: chatter, thanks, messages for others, or something already handled. reason: one short sentence for the log.',
    input_schema: object({ reason: text(1, 300) }, ['reason']),
  },
] as const satisfies readonly ToolDefinition[];

export type ToolName = (typeof LIST)[number]['name'];

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

/** The model tools, in 5.6's order, frozen all the way down. */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = deepFreeze(LIST.map((t) => ({ name: t.name, description: t.description, input_schema: t.input_schema })));
export const TOOL_NAMES: readonly ToolName[] = Object.freeze(LIST.map((t) => t.name));

export const isToolName = (v: unknown): v is ToolName => typeof v === 'string' && (TOOL_NAMES as readonly string[]).includes(v);

/** What a tool does, for gates not in its schema: `read` (works while the policy is unavailable), `act` (refused then, counted against the event's action cap), `end` (no_action: ends the event). */
export const TOOL_KINDS: Readonly<Record<ToolName, 'read' | 'act' | 'end'>> = Object.freeze({
  get_history: 'read',
  list_chats: 'read',
  catch_up: 'act',
  brief: 'act',
  send_message: 'act',
  relay: 'act',
  ask_carlos: 'act',
  add_pending: 'act',
  update_pending: 'act',
  set_reminder: 'act',
  cancel_reminder: 'act',
  no_action: 'end',
});

// --- The served bytes ------------------------------------------------------------------------------

/** The fixed serializer of the served bytes: no whitespace, keys in written order. Refuses integer-like keys, undefined and non-finite numbers. */
export function orderedJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(orderedJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .map((k) => {
        if (/^(0|[1-9][0-9]*)$/.test(k)) throw new TypeError('orderedJson: an integer-like key would be reordered');
        return `${JSON.stringify(k)}:${orderedJson(o[k])}`;
      })
      .join(',')}}`;
  }
  if (v === undefined || typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') throw new TypeError('orderedJson: not a JSON value');
  if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('orderedJson: not a finite number');
  return JSON.stringify(v);
}

/** Key-sorted JSON with no whitespace, for hashing a tool's input (the audit's inputHash). Never used for the served definitions. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(',')}}`;
  }
  if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('canonicalJson: not a finite number');
  return JSON.stringify(v);
}

/** The body of GET /tools/v1/definitions, computed once at start. */
export const DEFINITIONS_BODY: Buffer = Buffer.from(orderedJson(TOOL_DEFINITIONS), 'utf8');
/** Its strong ETag: "sha256-<hex>". The loop refuses to go on if it changes mid-run. */
export const DEFINITIONS_ETAG = `"sha256-${createHash('sha256').update(DEFINITIONS_BODY).digest('hex')}"`;
