// Offline: every model/ schema converts to a Mongo $jsonSchema without forbidden keywords.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { toMongoSchema } from '../../db/to-mongo-schema.js';

const MODEL = new URL('../../model/', import.meta.url);
const all = readdirSync(MODEL)
  .filter((f) => f.endsWith('.schema.json'))
  .sort()
  .map((f) => ({ name: f.slice(0, -'.schema.json'.length), schema: JSON.parse(readFileSync(new URL(f, MODEL), 'utf8')) }));
const schemas = all.map((x) => x.schema);

const FORBIDDEN = ['$ref', '$schema', '$id', '$defs', '$comment', 'format', 'type'];

// Keys of `properties` / `patternProperties` are field names, not keywords.
function keywords(node, found = new Set()) {
  if (Array.isArray(node)) node.forEach((n) => keywords(n, found));
  else if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      found.add(k);
      if (k === 'properties' || k === 'patternProperties') Object.values(v).forEach((n) => keywords(n, found));
      else if (k !== 'enum') keywords(v, found);
    }
  }
  return found;
}

describe('toMongoSchema', () => {
  for (const { name, schema } of all) {
    test(`${name} converts with no forbidden keyword`, () => {
      const out = toMongoSchema(schema, schemas);
      assert.deepEqual(Object.keys(out), ['$jsonSchema']);
      const found = keywords(out);
      for (const f of FORBIDDEN) assert.ok(!found.has(f), `${name}: output contains ${f}`);
    });
  }

  test('recursive condition ref becomes a plain object', () => {
    const rule = all.find((x) => x.name === 'rule').schema;
    assert.match(JSON.stringify(toMongoSchema(rule, schemas)), /"bsonType":"object"\}/);
  });

  test('type mapping', () => {
    const out = toMongoSchema({ $id: 'x', type: ['integer', 'null'] }, []);
    assert.deepEqual(out.$jsonSchema.bsonType, ['int', 'long', 'null']);
  });

  test('unknown keyword throws', () => {
    assert.throws(() => toMongoSchema({ type: 'string', const: 1 }, []), /unsupported keyword "const"/);
  });
});
