// Stored entities: one Mongo collection each, validated by model/<schema>.schema.json.
export const COLLECTIONS = {
  chats: 'chat',
  persons: 'person',
  sessions: 'session',
  routes: 'route',
  rules: 'rule',
  grants: 'grant',
  relays: 'relay',
  settings: 'settings',
};

// Policy version document: every policy writer bumps it in its transaction (docs/phase-2.md §7).
export const POLICY_META = 'policy_meta';
export const POLICY_VERSION_ID = 'version';
// Exactly-once record of applied proposals; insert-only (docs/phase-2.md §7).
export const POLICY_APPLIED = 'policy_applied';
