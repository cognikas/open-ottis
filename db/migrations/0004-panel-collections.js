// Panel collections (betterauth_*, ottismanager_*) and their indexes (docs/phase-1-g.md §8).
// Frozen; names must equal db/panel-collections.json. The panel's Mongo user cannot create indexes.
const DAY = 24 * 60 * 60;

const COLLECTIONS = {
  betterauth_user: [{ name: 'email_unique', key: { email: 1 }, unique: true }],
  betterauth_session: [
    { name: 'token_unique', key: { token: 1 }, unique: true },
    { name: 'userId', key: { userId: 1 } },
    // Expired sessions go away on their own.
    { name: 'expiresAt_ttl', key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ],
  betterauth_account: [{ name: 'userId', key: { userId: 1 } }],
  betterauth_verification: [
    { name: 'identifier', key: { identifier: 1 } },
    { name: 'expiresAt_ttl', key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ],
  betterauth_two_factor: [
    { name: 'userId', key: { userId: 1 } },
    { name: 'secret', key: { secret: 1 } },
  ],
  betterauth_apikey: [
    { name: 'key', key: { key: 1 } },
    { name: 'referenceId', key: { referenceId: 1 } },
    { name: 'configId', key: { configId: 1 } },
  ],
  betterauth_rate_limit: [{ name: 'key_unique', key: { key: 1 }, unique: true }],
  // Audit retention: 180 days.
  ottismanager_audit: [
    { name: 'at_ttl_180d', key: { at: 1 }, expireAfterSeconds: 180 * DAY },
    { name: 'type_at', key: { type: 1, at: -1 } },
    { name: 'actor_userId_at', key: { 'actor.userId': 1, at: -1 } },
  ],
  ottismanager_alerts: [{ name: 'at_ttl_180d', key: { at: 1 }, expireAfterSeconds: 180 * DAY }],
  // A step-up counts for 10 minutes; the record goes after 15.
  ottismanager_stepup: [
    { name: 'at_ttl_15m', key: { at: 1 }, expireAfterSeconds: 15 * 60 },
    { name: 'userId', key: { userId: 1 } },
  ],
};

export default {
  id: '0004-panel-collections',
  collections: Object.keys(COLLECTIONS),
  indexes: COLLECTIONS,
  async up(db) {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, specs] of Object.entries(COLLECTIONS)) {
      if (!existing.has(name)) await db.createCollection(name);
      for (const { key, ...options } of specs) await db.collection(name).createIndex(key, options);
    }
  },
};
