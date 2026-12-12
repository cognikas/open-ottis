// Indexes (docs/phase-1.md §7); createIndex is idempotent.
const INDEXES = {
  chats: [
    { name: 'waIds_unique', key: { waIds: 1 }, unique: true },
    { name: 'monitoring_mode', key: { 'monitoring.mode': 1 } },
    { name: 'personId', key: { personId: 1 } },
  ],
  persons: [
    { name: 'waIds_unique', key: { waIds: 1 }, unique: true },
    {
      name: 'trust_carlos_unique',
      key: { trust: 1 },
      unique: true,
      partialFilterExpression: { trust: 'carlos-whatsapp' },
    },
  ],
  sessions: [
    { name: 'name_unique', key: { name: 1 }, unique: true },
    { name: 'aliases', key: { aliases: 1 } },
  ],
  routes: [
    { name: 'chatId_sessionId_unique', key: { chatId: 1, sessionId: 1 }, unique: true },
    { name: 'sessionId_status', key: { sessionId: 1, status: 1 } },
    { name: 'grantId', key: { grantId: 1 } },
  ],
  rules: [{ name: 'action_enabled_priority', key: { action: 1, enabled: 1, priority: -1 } }],
  grants: [
    { name: 'status_validUntil', key: { status: 1, validUntil: 1 } },
    { name: 'appliesTo_chatIds', key: { 'appliesTo.chatIds': 1 } },
    { name: 'appliesTo_sessionIds', key: { 'appliesTo.sessionIds': 1 } },
  ],
  relays: [
    { name: 'status_heldUntil', key: { status: 1, heldUntil: 1 } },
    { name: 'routeId', key: { routeId: 1 } },
  ],
};

export default {
  id: '0002-indexes',
  async up(db) {
    for (const [coll, specs] of Object.entries(INDEXES)) {
      for (const { key, ...options } of specs) await db.collection(coll).createIndex(key, options);
    }
  },
};
