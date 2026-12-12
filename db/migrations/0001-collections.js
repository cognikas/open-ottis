// Frozen: later collections come from new migrations.
const COLLECTIONS = ['chats', 'persons', 'sessions', 'routes', 'rules', 'grants', 'relays', 'settings'];

// Creates every stored collection if missing. Validators are applied by syncValidators.
export default {
  id: '0001-collections',
  async up(db) {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const name of COLLECTIONS) {
      if (!existing.has(name)) await db.createCollection(name);
    }
  },
};
