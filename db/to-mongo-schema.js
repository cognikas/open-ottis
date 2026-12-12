// Converts a model/ JSON Schema to a MongoDB $jsonSchema validator (docs/phase-1.md §7); throws outside the keyword table.

const DROPPED = new Set(['$schema', '$id', '$defs', '$comment', 'format']);
const KEPT = new Set([
  'enum', 'required', 'additionalProperties', 'minItems', 'maxItems', 'uniqueItems', 'minLength',
  'maxLength', 'pattern', 'minimum', 'maximum', 'minProperties', 'maxProperties', 'title',
  'description',
]);
const SCHEMA_KEYWORDS = new Set(['items', 'not']); // value is a schema
const SCHEMA_LISTS = new Set(['allOf', 'anyOf', 'oneOf']);
const SCHEMA_MAPS = new Set(['properties', 'patternProperties']);

const BSON = {
  string: ['string'],
  boolean: ['bool'],
  object: ['object'],
  array: ['array'],
  null: ['null'],
  integer: ['int', 'long'],
  number: ['int', 'long', 'double', 'decimal'],
};

function mapType(type) {
  const types = Array.isArray(type) ? type : [type];
  const out = [];
  for (const t of types) {
    if (!BSON[t]) throw new Error(`to-mongo-schema: unsupported type ${JSON.stringify(t)}`);
    for (const b of BSON[t]) if (!out.includes(b)) out.push(b);
  }
  return out.length === 1 ? out[0] : out;
}

/**
 * @param {object} schema  a model schema (with $id)
 * @param {object|Array} allSchemas  every model schema, looked up by $id
 * @returns {{ $jsonSchema: object }}
 */
export function toMongoSchema(schema, allSchemas) {
  const byId = new Map();
  for (const s of Array.isArray(allSchemas) ? allSchemas : Object.values(allSchemas ?? {})) {
    if (s?.$id) byId.set(s.$id, s);
  }
  if (schema.$id) byId.set(schema.$id, schema);

  function resolve(ref, doc) {
    const [base, pointer = ''] = ref.split('#');
    const target = base ? byId.get(base) : doc;
    if (!target) throw new Error(`to-mongo-schema: unresolved $ref ${ref}`);
    let node = target;
    for (const part of pointer.split('/').filter(Boolean)) {
      node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')];
    }
    if (node === undefined) throw new Error(`to-mongo-schema: unresolved $ref ${ref}`);
    return { node, doc: target, key: `${target.$id ?? ''}#${pointer}` };
  }

  function convert(node, doc, stack, path) {
    if (node === true || node === false || typeof node !== 'object' || node === null || Array.isArray(node)) {
      throw new Error(`to-mongo-schema: schema expected at ${path}`);
    }
    // A $ref is a whole schema; siblings are only annotations.
    if ('$ref' in node) {
      const r = resolve(node.$ref, doc);
      if (stack.includes(r.key)) return { bsonType: 'object' };
      const inner = convert(r.node, r.doc, [...stack, r.key], `${path}->${node.$ref}`);
      for (const k of ['title', 'description']) if (k in node) inner[k] = node[k];
      for (const k of Object.keys(node)) {
        if (!['$ref', 'title', 'description', '$comment'].includes(k)) {
          throw new Error(`to-mongo-schema: keyword "${k}" next to $ref at ${path}`);
        }
      }
      return inner;
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (DROPPED.has(k)) continue;
      if (k === 'type') out.bsonType = mapType(v);
      else if (KEPT.has(k)) {
        out[k] = k === 'additionalProperties' && typeof v === 'object'
          ? convert(v, doc, stack, `${path}/${k}`)
          : v;
      } else if (SCHEMA_KEYWORDS.has(k)) out[k] = convert(v, doc, stack, `${path}/${k}`);
      else if (SCHEMA_LISTS.has(k)) out[k] = v.map((s, i) => convert(s, doc, stack, `${path}/${k}/${i}`));
      else if (SCHEMA_MAPS.has(k)) {
        out[k] = Object.fromEntries(
          Object.entries(v).map(([name, s]) => [name, convert(s, doc, stack, `${path}/${k}/${name}`)]),
        );
      } else throw new Error(`to-mongo-schema: unsupported keyword "${k}" at ${path || '/'}`);
    }
    return out;
  }

  const root = convert(schema, schema, [`${schema.$id ?? ''}#`], '');
  return { $jsonSchema: root };
}
