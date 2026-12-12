// The tools service's collections (docs/phase-2b.md §14): events, box_state, ottistools_*, and
// ottismanager_presence, each with indexes, TTL and a backstop $jsonSchema validator (objects stay open; dates are BSON dates).
// Frozen; names must equal db/tools-collections.json and the panel's presence entry.
const DAY = 24 * 60 * 60;

const EVENTS = 'events';
const BOX_STATE = 'box_state';
const ACTIONS = 'ottistools_actions';
const QUESTIONS = 'ottistools_questions';
const APPROVALS = 'ottistools_approvals';
const INBOX = 'ottistools_inbox';
const PENDING = 'ottistools_pending';
const REMINDERS = 'ottistools_reminders';
const MEDIA = 'ottistools_media';
const TALK = 'ottistools_talk';
const AUDIT = 'ottistools_audit';
const STATE = 'ottistools_state';
const RATE_LIMIT = 'ottistools_ratelimit';
const PRESENCE = 'ottismanager_presence';

// evt:<local date as YYYYMMDD>-<10 random>, the shape of proposal and grant ids.
const EVT = '^evt:[0-9]{8}-[a-z0-9]{10}$';
const SESSION = '^session:[a-z0-9]+(-[a-z0-9]+)*$';
const PERSON = '^person:[a-z0-9]+(-[a-z0-9]+)*$';
const HEX64 = '^[0-9a-f]{64}$';
// A token's dedupe key names it by its id, never the token.
const RAW_TOKEN = 'ottis_[A-Za-z]{64}';
const TRUST = ['carlos-session', 'carlos-whatsapp', 'internal-session', 'allowlisted-person', 'external'];

const EVENT_KINDS = ['wa-message', 'carlos-session', 'session-request', 'reminder', 'schedule'];
const EVENT_SOURCES = ['listener', 'injector', 'panel', 'tools'];
const EVENT_STATUSES = ['new', 'queued', 'taken', 'done', 'failed', 'expired', 'handled'];
const OUTCOMES = ['acted', 'no_action', 'asked', 'held', 'failed'];
const PENDING_STATUSES = ['open', 'closed'];
const REMINDER_STATUSES = ['scheduled', 'fired', 'cancelled', 'expired'];

const str = (maxLength, extra = {}) => ({ bsonType: 'string', maxLength, ...extra });
const date = { bsonType: 'date' };
const dateOrNull = { bsonType: ['date', 'null'] };
const bool = { bsonType: 'bool' };
const count = { bsonType: ['int', 'long'], minimum: 0 };
const evtId = str(30, { pattern: EVT });
const status = str(40, { minLength: 1 });
const chatRef = { bsonType: ['string', 'null'], maxLength: 200 };
const keys = { bsonType: 'array', items: str(200) };

// §4.1. `seen` items are not typed.
const EVENT_SCHEMA = {
  bsonType: 'object',
  required: ['_id', 'kind', 'source', 'at', 'expiresAt', 'dedupeKey', 'raw', 'status'],
  properties: {
    _id: evtId,
    kind: { enum: EVENT_KINDS },
    source: { enum: EVENT_SOURCES },
    at: date,
    expiresAt: date,
    dedupeKey: str(300, { minLength: 1, not: { pattern: RAW_TOKEN } }),
    raw: { bsonType: 'object' },
    chatId: chatRef,
    actor: { bsonType: 'object', properties: { trust: { enum: TRUST } } },
    addressed: bool,
    view: { bsonType: 'object' },
    links: { bsonType: 'object', properties: { questionId: str(100), reminderId: str(100), approvalId: str(100) } },
    seen: { bsonType: 'object', properties: { messages: { bsonType: 'array', maxItems: 200 }, chats: { bsonType: 'array' } } },
    counters: { bsonType: 'object', properties: { modelCalls: count, actions: count, reads: count, inputErrors: count } },
    status: { enum: EVENT_STATUSES },
    lease: { bsonType: ['object', 'null'], required: ['by', 'until'], properties: { by: str(100), until: date } },
    outcome: { bsonType: 'object', required: ['kind'], properties: { kind: { enum: OUTCOMES }, code: str(60) } },
    // The tools' HMACs (tools/events/seal.ts): insert on the events they insert, intake once taken in.
    seal: { bsonType: 'object', properties: { insert: str(64, { pattern: HEX64 }), intake: str(64, { pattern: HEX64 }) } },
  },
};

// §4.4, §5.4, §5.5: one action per (event, tool_use id); the text lives here, never in the audit.
const ACTION_SCHEMA = {
  bsonType: 'object',
  required: ['eventId', 'toolUseId', 'status', 'at'],
  properties: {
    eventId: evtId,
    toolUseId: str(100, { minLength: 1 }),
    tool: str(40),
    status,
    at: date,
    heldUntil: dateOrNull,
    chatId: chatRef,
    textHash: str(64, { pattern: HEX64 }),
    sentKeys: keys,
  },
};

// §6.2: a ref of 4 capital letters; one key per owner number.
const QUESTION_SCHEMA = {
  bsonType: 'object',
  required: ['ref', 'status', 'at'],
  properties: {
    ref: str(4, { pattern: '^[A-Z]{4}$' }),
    status,
    at: date,
    eventId: evtId,
    sessionId: str(100, { pattern: SESSION }),
    sentKeys: keys,
  },
};

// §7: one approval per action, named by the action's id; the action's exactly-once claim stays in the action.
const APPROVAL_SCHEMA = {
  bsonType: 'object',
  required: ['actionId', 'status', 'at'],
  properties: { actionId: str(100, { minLength: 1 }), status, at: date, eventId: evtId },
};

// §6.3: every item expires (14 days unread, 7 after it is read).
const INBOX_SCHEMA = {
  bsonType: 'object',
  required: ['sessionId', 'kind', 'at', 'expiresAt'],
  properties: {
    sessionId: str(100, { pattern: SESSION }),
    kind: str(40, { minLength: 1 }),
    at: date,
    readAt: dateOrNull,
    expiresAt: date,
  },
};

// §10: an open item never expires; a closed one must (closed + 90 days).
const PENDING_SCHEMA = {
  bsonType: 'object',
  required: ['_id', 'chatId', 'eventId', 'summary', 'reasons', 'status', 'at'],
  properties: {
    _id: { bsonType: 'string', pattern: '^pend:[A-Za-z0-9_-]{1,64}$' },
    chatId: str(200, { minLength: 1 }),
    personId: str(100, { pattern: PERSON }),
    eventId: evtId,
    summary: str(300, { minLength: 1 }),
    reasons: { bsonType: 'array', items: str(500, { minLength: 1 }) },
    status: { enum: PENDING_STATUSES },
    closedBecause: str(300),
    at: date,
    closedAt: date,
    expiresAt: date,
  },
  anyOf: [
    { properties: { status: { enum: ['open'] } }, not: { required: ['expiresAt'] } },
    { properties: { status: { enum: ['closed'] } }, required: ['closedAt', 'expiresAt'] },
  ],
};

// §10: every reminder carries the date it goes (kept 30 days once fired or cancelled).
const REMINDER_SCHEMA = {
  bsonType: 'object',
  required: ['_id', 'chatId', 'topic', 'dueAt', 'status', 'setUnder', 'expiresAt'],
  properties: {
    _id: { bsonType: 'string', pattern: '^rem:[A-Za-z0-9_-]{1,64}$' },
    chatId: str(200, { minLength: 1 }),
    topic: str(60, { minLength: 1 }),
    note: str(300),
    dueAt: date,
    status: { enum: REMINDER_STATUSES },
    setUnder: { bsonType: 'object', required: ['eventId', 'addressed'], properties: { eventId: evtId, addressed: bool } },
    firedEventId: evtId,
    expiresAt: date,
  },
};

// §5.6: what was saved, never the file itself.
const MEDIA_SCHEMA = {
  bsonType: 'object',
  required: ['chatId', 'messageKey', 'mime', 'size', 'sha256', 'at'],
  properties: {
    chatId: str(200, { minLength: 1 }),
    messageKey: str(200, { minLength: 1 }),
    mime: str(100, { minLength: 1 }),
    size: count,
    sha256: str(64, { pattern: HEX64 }),
    at: date,
  },
};

// §7: a line counts only when its author is the owner user, so each names its panel user id.
const TALK_SCHEMA = {
  bsonType: 'object',
  required: ['at', 'userId'],
  properties: { at: date, userId: str(100, { minLength: 1 }), text: str(4000), eventId: evtId },
};

// §5.8: append-only, never message text; a backstop refusing text-carrying field names at the top level.
const AUDIT_SCHEMA = {
  bsonType: 'object',
  required: ['at'],
  properties: {
    at: date,
    eventId: { bsonType: ['string', 'null'] },
    toolUseId: { bsonType: ['string', 'null'] },
    tool: { bsonType: ['string', 'null'] },
    caller: { bsonType: 'object', properties: { tokenId: { bsonType: 'string' }, kind: { bsonType: 'string' } } },
    actor: { bsonType: ['object', 'null'], properties: { trust: { enum: TRUST } } },
  },
  not: { anyOf: [{ required: ['text'] }, { required: ['body'] }, { required: ['caption'] }, { required: ['quoted'] }] },
};

// §7, §11: the Stop switch; the tools only read it, the panel only updates it.
const STATE_SCHEMA = {
  bsonType: 'object',
  required: ['_id', 'running'],
  properties: { _id: { enum: ['state'] }, running: bool, liveSendsApprovedAt: dateOrNull, at: date },
};

// §8: 'slot:ottis' (the lease) and 'health' (failures in a row).
const BOX_STATE_SCHEMA = {
  bsonType: 'object',
  required: ['_id'],
  properties: {
    _id: str(64, { minLength: 1 }),
    holder: { bsonType: ['string', 'null'], maxLength: 100 },
    callId: { bsonType: ['string', 'null'], maxLength: 100 },
    until: dateOrNull,
  },
};

const AT_ONLY = { bsonType: 'object', required: ['at'], properties: { at: date } };

const VALIDATORS = {
  [EVENTS]: EVENT_SCHEMA,
  [ACTIONS]: ACTION_SCHEMA,
  [QUESTIONS]: QUESTION_SCHEMA,
  [APPROVALS]: APPROVAL_SCHEMA,
  [INBOX]: INBOX_SCHEMA,
  [PENDING]: PENDING_SCHEMA,
  [REMINDERS]: REMINDER_SCHEMA,
  [MEDIA]: MEDIA_SCHEMA,
  [TALK]: TALK_SCHEMA,
  [AUDIT]: AUDIT_SCHEMA,
  [STATE]: STATE_SCHEMA,
  [BOX_STATE]: BOX_STATE_SCHEMA,
  [RATE_LIMIT]: AT_ONLY,
  [PRESENCE]: AT_ONLY,
};

const ttl = (field, seconds, unit) => ({ name: `${field}_ttl${unit ? `_${unit}` : ''}`, key: { [field]: 1 }, expireAfterSeconds: seconds });
const EXPIRES = ttl('expiresAt', 0);

// §14's table. A TTL index on `at` is also the plain `{at}` index.
const INDEXES = {
  [EVENTS]: [
    { name: 'dedupeKey_unique', key: { dedupeKey: 1 }, unique: true },
    { name: 'status_at', key: { status: 1, at: 1 } },
    { name: 'status_lease_until', key: { status: 1, 'lease.until': 1 } },
    { name: 'chatId_at', key: { chatId: 1, at: 1 } },
    { name: 'actor_trust_at', key: { 'actor.trust': 1, at: 1 } },
    EXPIRES,
  ],
  [ACTIONS]: [
    { name: 'eventId_toolUse_unique', key: { eventId: 1, toolUseId: 1 }, unique: true },
    { name: 'status_heldUntil', key: { status: 1, heldUntil: 1 } },
    { name: 'chatId_textHash_at', key: { chatId: 1, textHash: 1, at: 1 } },
    { name: 'sentKeys', key: { sentKeys: 1 } },
    // Unknown-outcome sweep (§5.7): only actions with a check due are indexed.
    { name: 'checkAt_due', key: { checkAt: 1 }, partialFilterExpression: { checkAt: { $type: 'date' } } },
    ttl('at', 30 * DAY, '30d'),
  ],
  [QUESTIONS]: [
    { name: 'status_at', key: { status: 1, at: 1 } },
    { name: 'sentKeys', key: { sentKeys: 1 } },
    { name: 'ref_status', key: { ref: 1, status: 1 } },
    { name: 'sessionId_status', key: { sessionId: 1, status: 1 } },
    ttl('at', 30 * DAY, '30d'),
  ],
  [APPROVALS]: [
    { name: 'status_at', key: { status: 1, at: 1 } },
    { name: 'actionId_unique', key: { actionId: 1 }, unique: true },
    ttl('at', 30 * DAY, '30d'),
  ],
  [INBOX]: [{ name: 'sessionId_readAt_at', key: { sessionId: 1, readAt: 1, at: 1 } }, EXPIRES],
  [PENDING]: [
    { name: 'status_at', key: { status: 1, at: 1 } },
    { name: 'chatId_status', key: { chatId: 1, status: 1 } },
    // One open item per person and summary.
    { name: 'pending_open_unique', key: { chatId: 1, personId: 1, summaryKey: 1 }, unique: true, partialFilterExpression: { status: 'open', summaryKey: { $exists: true } } },
    EXPIRES,
  ],
  [REMINDERS]: [
    // One scheduled reminder per chat and topic.
    { name: 'chatId_topic_scheduled_unique', key: { chatId: 1, topic: 1 }, unique: true, partialFilterExpression: { status: 'scheduled' } },
    { name: 'status_dueAt', key: { status: 1, dueAt: 1 } },
    EXPIRES,
  ],
  // The service also deletes files older than 14 days from its volume.
  [MEDIA]: [{ name: 'chatId_messageKey_unique', key: { chatId: 1, messageKey: 1 }, unique: true }, ttl('at', 14 * DAY, '14d')],
  [TALK]: [ttl('at', 30 * DAY, '30d')],
  [AUDIT]: [
    { name: 'eventId_at', key: { eventId: 1, at: 1 } },
    { name: 'tool_at', key: { tool: 1, at: 1 } },
    { name: 'caller_tokenId_at', key: { 'caller.tokenId': 1, at: 1 } },
    ttl('at', 180 * DAY, '180d'),
  ],
  [STATE]: [],
  [BOX_STATE]: [],
  [RATE_LIMIT]: [ttl('at', 2 * DAY, '2d')],
  [PRESENCE]: [ttl('at', DAY, '1d')],
};

export default {
  id: '0007-tools-collections',
  collections: Object.keys(INDEXES),
  indexes: INDEXES,
  validators: VALIDATORS,
  async up(db) {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, specs] of Object.entries(INDEXES)) {
      const options = { validator: { $jsonSchema: VALIDATORS[name] }, validationLevel: 'strict', validationAction: 'error' };
      if (existing.has(name)) await db.command({ collMod: name, ...options });
      else await db.createCollection(name, options);
      for (const { key, ...opts } of specs) await db.collection(name).createIndex(key, opts);
    }
    // The Stop switch: created once, running; a re-run never turns it back on.
    await db.collection(STATE).updateOne({ _id: 'state' }, { $setOnInsert: { running: true, at: new Date() } }, { upsert: true });
  },
};
