// Adds `before` (stored values a proposal's update sets or unsets) to the 0005 validator (docs/phase-2.md §6). Idempotent.
const PROPOSALS = 'ottismanager_proposals';
const BEFORE = { bsonType: 'object' };

export default {
  id: '0006-proposal-before',
  async up(db) {
    const [info] = await db.listCollections({ name: PROPOSALS }).toArray();
    const schema = info?.options?.validator?.$jsonSchema;
    if (!schema || schema.additionalProperties !== false || typeof schema.properties !== 'object') {
      throw new Error(`${PROPOSALS} has no 0005 validator to extend; stopping`);
    }
    const validator = { $jsonSchema: { ...schema, properties: { ...schema.properties, before: BEFORE } } };
    await db.command({ collMod: PROPOSALS, validator, validationLevel: 'strict', validationAction: 'error' });
  },
};
