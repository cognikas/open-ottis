// Model schemas (model/*.schema.json), offline with ajv: each compiles in strict mode, uses only keywords the Mongo converter handles,
// accepts its valid fixtures and rejects each invalid one for the stated reason. Fixtures are fake; a guard fails on a real-looking id.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import Ajv2020 from 'ajv/dist/2020.js';

const MODEL = new URL('../../model/', import.meta.url);
const FIXTURES = new URL('../fixtures/model/', import.meta.url);
const readJson = (url) => JSON.parse(readFileSync(url, 'utf8'));

const schemas = Object.fromEntries(
  readdirSync(MODEL)
    .filter((f) => f.endsWith('.schema.json'))
    .sort()
    .map((f) => [f.slice(0, -'.schema.json'.length), readJson(new URL(f, MODEL))]),
);

// Stored entities (one Mongo collection each) plus the engine's request and decision contracts.
const STORED = ['chat', 'person', 'session', 'route', 'rule', 'grant', 'relay', 'settings'];
const ENTITIES = [...STORED, 'request', 'decision'];

// Keywords the schemas may use (mapped to Mongo $jsonSchema or dropped on purpose; docs/phase-1.md); anything else fails here.
const ALLOWED_KEYWORDS = new Set([
  '$schema', '$id', '$ref', '$defs', '$comment', 'title', 'description', 'format',
  'type', 'enum', 'required', 'properties', 'additionalProperties', 'patternProperties',
  'items', 'minItems', 'maxItems', 'uniqueItems', 'minLength', 'maxLength', 'pattern',
  'minimum', 'maximum', 'minProperties', 'maxProperties', 'allOf', 'anyOf', 'oneOf', 'not',
]);

// Invalid fixtures and the error each must produce (instancePath + keyword, and for `required`
// the missing property), so a fixture cannot pass by failing for some other reason.
const INVALID = {
  'chat/invalid-group-with-dm-id.json': { instancePath: '', keyword: 'anyOf' },
  'chat/invalid-unknown-mode.json': { instancePath: '/monitoring/mode', keyword: 'enum' },
  'chat/invalid-extra-field.json': { instancePath: '', keyword: 'additionalProperties' },
  'person/invalid-excluded-with-name.json': { instancePath: '', keyword: 'anyOf' },
  'person/invalid-bad-phone.json': { instancePath: '/phones/0', keyword: 'pattern' },
  'session/invalid-carlos-session-trust.json': { instancePath: '/trust', keyword: 'enum' },
  'session/invalid-missing-kind.json': { instancePath: '', keyword: 'required', missing: 'kind' },
  'route/invalid-out-with-in-text.json': { instancePath: '', keyword: 'anyOf' },
  'route/invalid-direction.json': { instancePath: '/direction', keyword: 'enum' },
  'rule/invalid-effect.json': { instancePath: '/effect', keyword: 'enum' },
  'rule/invalid-leaf-op.json': { instancePath: '/when/all/0', keyword: 'oneOf' },
  'rule/invalid-path-root.json': { instancePath: '/when/path', keyword: 'pattern' },
  'grant/invalid-missing-words.json': { instancePath: '/by', keyword: 'required', missing: 'words' },
  'grant/invalid-empty-applies-to.json': { instancePath: '/appliesTo', keyword: 'minProperties' },
  'relay/invalid-held-without-reason.json': { instancePath: '', keyword: 'required', missing: 'heldReason' },
  'relay/invalid-two-endpoints.json': { instancePath: '/from', keyword: 'maxProperties' },
  'settings/invalid-id.json': { instancePath: '/_id', keyword: 'enum' },
  'request/invalid-unknown-trust.json': { instancePath: '/actor/trust', keyword: 'enum' },
  'request/invalid-missing-now.json': { instancePath: '/context', keyword: 'required', missing: 'now' },
  'decision/invalid-verdict.json': { instancePath: '/verdict', keyword: 'enum' },
};

function makeAjv() {
  const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: true });
  // ajv-formats is not a dependency: the pattern in common#/$defs/isoDateTime fixes the shape,
  // and this rejects impossible dates (month 13, day 32).
  ajv.addFormat('date-time', { type: 'string', validate: (s) => !Number.isNaN(Date.parse(s)) });
  for (const schema of Object.values(schemas)) ajv.addSchema(schema);
  return ajv;
}

function fixtures(entity) {
  const dir = new URL(`${entity}/`, FIXTURES);
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => ({ name: `${entity}/${f}`, valid: f.startsWith('valid-'), doc: readJson(new URL(f, dir)) }));
}

// Visits every subschema with its JSON pointer.
function walkSchema(schema, at, visit) {
  if (typeof schema !== 'object' || schema === null) return;
  visit(schema, at);
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'properties' || k === 'patternProperties' || k === '$defs') {
      for (const [name, sub] of Object.entries(v)) walkSchema(sub, `${at}/${k}/${name}`, visit);
    } else if (k === 'items' || k === 'not' || k === 'additionalProperties') {
      walkSchema(v, `${at}/${k}`, visit);
    } else if (k === 'allOf' || k === 'anyOf' || k === 'oneOf') {
      v.forEach((sub, i) => walkSchema(sub, `${at}/${k}/${i}`, visit));
    }
  }
}

function* allStrings(v) {
  if (typeof v === 'string') yield v;
  else if (Array.isArray(v)) for (const x of v) yield* allStrings(x);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      yield k;
      yield* allStrings(x);
    }
  }
}

describe('model schemas', () => {
  test('one schema per entity, plus common', () => {
    assert.deepEqual(Object.keys(schemas).sort(), ['common', ...ENTITIES].sort());
  });

  test('every schema is draft 2020-12 with a urn:ottis:model id', () => {
    for (const [name, schema] of Object.entries(schemas)) {
      assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema', name);
      assert.equal(schema.$id, `urn:ottis:model:${name}`, name);
    }
  });

  test('entities are closed objects; stored ones require a string _id', () => {
    for (const name of ENTITIES) {
      const s = schemas[name];
      assert.equal(s.type, 'object', name);
      assert.equal(s.additionalProperties, false, name);
      if (STORED.includes(name)) {
        assert.ok(s.required.includes('_id'), `${name} requires _id`);
        assert.ok(s.properties._id, `${name} declares _id`);
      }
    }
  });

  test('only keywords that convert to Mongo $jsonSchema', () => {
    const bad = [];
    for (const [name, schema] of Object.entries(schemas)) {
      walkSchema(schema, name, (sub, at) => {
        for (const k of Object.keys(sub)) if (!ALLOWED_KEYWORDS.has(k)) bad.push(`${at}: ${k}`);
      });
    }
    assert.deepEqual(bad, []);
  });

  test('all schemas compile in ajv strict mode', () => {
    const ajv = makeAjv();
    for (const name of Object.keys(schemas)) assert.ok(ajv.getSchema(`urn:ottis:model:${name}`), name);
  });
});

describe('fixtures', () => {
  const ajv = makeAjv();

  for (const entity of ENTITIES) {
    describe(entity, () => {
      const validate = ajv.getSchema(`urn:ottis:model:${entity}`);
      const list = fixtures(entity);

      test('has at least one valid and one invalid fixture', () => {
        assert.ok(list.some((f) => f.valid), 'no valid fixture');
        assert.ok(list.some((f) => !f.valid), 'no invalid fixture');
      });

      for (const f of list) {
        if (f.valid) {
          test(`accepts ${f.name}`, () => {
            const ok = validate(f.doc);
            assert.ok(ok, JSON.stringify(validate.errors, null, 2));
          });
        } else {
          test(`rejects ${f.name} for the stated reason`, () => {
            const want = INVALID[f.name];
            assert.ok(want, `${f.name} has no expected error in INVALID`);
            assert.equal(validate(f.doc), false, 'fixture was accepted');
            const hit = validate.errors.some(
              (e) =>
                e.instancePath === want.instancePath &&
                e.keyword === want.keyword &&
                (!want.missing || e.params.missingProperty === want.missing),
            );
            assert.ok(hit, `expected ${want.keyword} at "${want.instancePath}", got ${JSON.stringify(validate.errors, null, 2)}`);
          });
        }
      }
    });
  }

  test('every expected error belongs to a fixture on disk', () => {
    const onDisk = new Set(ENTITIES.flatMap((e) => fixtures(e).map((f) => f.name)));
    for (const name of Object.keys(INVALID)) assert.ok(onDisk.has(name), `${name} is missing`);
  });

  test('regexes in rule fixtures compile', () => {
    for (const f of fixtures('rule').filter((x) => x.valid)) {
      const leaves = [];
      const walk = (c) => {
        if (c.all) c.all.forEach(walk);
        else if (c.any) c.any.forEach(walk);
        else if (c.not) walk(c.not);
        else leaves.push(c);
      };
      walk(f.doc.when);
      for (const leaf of leaves.filter((l) => l.op === 'matches')) {
        assert.doesNotThrow(() => new RegExp(leaf.value, leaf.flags || ''), `${f.name}: ${leaf.value}`);
      }
    }
  });
});

describe('fixtures hold fake data only', () => {
  // Fake WhatsApp ids are zeros plus up to three digits (groups keep the 120363 prefix);
  // fake phone numbers use the +00 country code.
  const FAKE_WA_ID = /^(120363)?0+[1-9][0-9]{0,2}@(g\.us|c\.us|lid)$/;
  const all = ENTITIES.flatMap(fixtures);

  test('WhatsApp ids are fake', () => {
    const real = [];
    for (const f of all) {
      for (const s of allStrings(f.doc)) {
        for (const m of s.match(/[0-9-]+@(g\.us|c\.us|lid)/g) || []) if (!FAKE_WA_ID.test(m)) real.push(`${f.name}: ${m}`);
      }
    }
    assert.deepEqual(real, []);
  });

  test('phone numbers are fake', () => {
    const real = [];
    for (const f of all) {
      for (const s of allStrings(f.doc)) {
        for (const m of s.match(/\+[0-9][0-9 ]*/g) || []) if (!m.startsWith('+00 ')) real.push(`${f.name}: ${m}`);
      }
    }
    assert.deepEqual(real, []);
  });
});
