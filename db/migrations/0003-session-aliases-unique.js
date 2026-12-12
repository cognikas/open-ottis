// Replaces the plain {aliases: 1} index with a unique partial one (sessions without aliases excluded).
export default {
  id: '0003-session-aliases-unique',
  async up(db) {
    const sessions = db.collection('sessions');
    const indexes = await sessions.indexes();
    if (indexes.some((i) => i.name === 'aliases' && !i.unique)) await sessions.dropIndex('aliases');
    await sessions.createIndex(
      { aliases: 1 },
      { name: 'aliases_unique', unique: true, partialFilterExpression: { 'aliases.0': { $exists: true } } },
    );
  },
};
