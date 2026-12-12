// Proposals, their daily attempt slots, policy_meta (version) and policy_applied, with validators and
// indexes (docs/phase-2.md §6, §7). Frozen; panel names must equal db/panel-collections.json.
const DAY = 24 * 60 * 60;
const PROPOSALS = 'ottismanager_proposals';
const ATTEMPTS = 'ottismanager_proposal_attempts';
const META = 'policy_meta';
const APPLIED = 'policy_applied';
const PROPOSAL_ID = '^proposal:[0-9]{8}-[a-z0-9]{10}$';
const POLICY = ['chats', 'persons', 'sessions', 'routes', 'rules', 'grants', 'relays', 'settings'];
const STATUSES = ['pending', 'approved', 'applied', 'refused', 'rejected', 'expired', 'withdrawn'];
const OPEN = ['pending', 'approved'];

const str = (maxLength, extra = {}) => ({ bsonType: 'string', maxLength, ...extra });
const who = {
  bsonType: 'object',
  additionalProperties: false,
  required: ['userId'],
  properties: { userId: str(64), role: str(20) },
};

// Backstop validator; the panel validates with ajv first.
const PROPOSAL_SCHEMA = {
  bsonType: 'object',
  additionalProperties: false,
  required: ['_id', 'at', 'expiresAt', 'by', 'op', 'collection', 'docId', 'base', 'baseDigest', 'change', 'reason', 'review', 'status'],
  properties: {
    _id: str(64, { pattern: PROPOSAL_ID }),
    at: { bsonType: 'date' },
    expiresAt: { bsonType: 'date' },
    by: {
      bsonType: 'object',
      additionalProperties: false,
      required: ['kind', 'id'],
      properties: {
        kind: { enum: ['token', 'user'] },
        id: str(64),
        role: str(20),
        tokenId: str(64),
        tokenKind: { enum: ['personal', 'agent'] },
        purpose: str(60),
      },
    },
    quota: str(200),
    op: { enum: ['create', 'update'] },
    collection: { enum: POLICY },
    docId: str(200, { minLength: 1 }),
    base: { bsonType: ['string', 'null'], maxLength: 30 },
    baseDigest: { bsonType: ['string', 'null'], pattern: '^[0-9a-f]{64}$' },
    change: { bsonType: 'object' },
    reason: str(1000, { minLength: 1 }),
    review: { bsonType: 'object' },
    status: { enum: STATUSES },
    decidedBy: who,
    decidedAt: { bsonType: 'date' },
    appliedAt: { bsonType: 'date' },
    applyClaim: {
      bsonType: 'object',
      additionalProperties: false,
      required: ['at', 'userId'],
      properties: { at: { bsonType: 'date' }, userId: str(64) },
    },
    applied: { bsonType: 'object' },
    refusal: {
      bsonType: 'object',
      additionalProperties: false,
      required: ['code'],
      properties: { code: str(40), detail: str(300) },
    },
  },
};

const META_SCHEMA = {
  bsonType: 'object',
  additionalProperties: false,
  required: ['_id', 'n', 'at', 'by'],
  properties: {
    _id: { enum: ['version'] },
    n: { bsonType: ['int', 'long'], minimum: 0 },
    at: str(30),
    by: {
      bsonType: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: { kind: { enum: ['migration', 'seed', 'proposal'] }, id: str(64) },
    },
  },
};

// One create attempt: "<proposer>:<day>#<n>" (unique _id caps concurrent attempts).
const ATTEMPT_SCHEMA = {
  bsonType: 'object',
  additionalProperties: false,
  required: ['_id', 'at'],
  properties: { _id: str(200), at: { bsonType: 'date' } },
};

const APPLIED_SCHEMA = {
  bsonType: 'object',
  additionalProperties: false,
  required: ['_id', 'at', 'version'],
  properties: {
    _id: str(64, { pattern: PROPOSAL_ID }),
    at: { bsonType: 'date' },
    version: { bsonType: ['int', 'long'], minimum: 1 },
  },
};

const INDEXES = {
  [PROPOSALS]: [
    // 180 days, like the audit.
    { name: 'at_ttl_180d', key: { at: 1 }, expireAfterSeconds: 180 * DAY },
    { name: 'status_expiresAt', key: { status: 1, expiresAt: 1 } },
    // At most one open proposal per document.
    { name: 'open_per_doc_unique', key: { collection: 1, docId: 1 }, unique: true, partialFilterExpression: { status: { $in: OPEN } } },
    // The daily cap: one unique slot per proposal.
    { name: 'quota_unique', key: { quota: 1 }, unique: true, partialFilterExpression: { quota: { $exists: true } } },
    { name: 'by_id_at', key: { 'by.id': 1, at: -1 } },
    { name: 'by_tokenId_at', key: { 'by.tokenId': 1, at: -1 } },
  ],
  [ATTEMPTS]: [{ name: 'at_ttl_2d', key: { at: 1 }, expireAfterSeconds: 2 * DAY }],
  [META]: [],
  // 180 days from the apply.
  [APPLIED]: [{ name: 'at_ttl_180d', key: { at: 1 }, expireAfterSeconds: 180 * DAY }],
};

const VALIDATORS = { [PROPOSALS]: PROPOSAL_SCHEMA, [ATTEMPTS]: ATTEMPT_SCHEMA, [META]: META_SCHEMA, [APPLIED]: APPLIED_SCHEMA };

export default {
  id: '0005-proposals',
  collections: Object.keys(INDEXES),
  indexes: INDEXES,
  async up(db) {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, specs] of Object.entries(INDEXES)) {
      const options = { validator: { $jsonSchema: VALIDATORS[name] }, validationLevel: 'strict', validationAction: 'error' };
      if (existing.has(name)) await db.command({ collMod: name, ...options });
      else await db.createCollection(name, options);
      for (const { key, ...opts } of specs) await db.collection(name).createIndex(key, opts);
    }
    // Created once, never reset by a re-run.
    await db.collection(META).updateOne(
      { _id: 'version' },
      { $setOnInsert: { n: 0, at: new Date().toISOString(), by: { kind: 'migration', id: '0005-proposals' } } },
      { upsert: true },
    );
  },
};
