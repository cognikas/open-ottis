// The model tools' definitions: the ordered, frozen list, binding descriptions, served bytes and pinned ETag, and
// the input check (ajv strict, id patterns, no hidden characters in any string).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { canonicalJson, CHAT, DEFINITIONS_BODY, DEFINITIONS_ETAG, ISO_TIME, MSG, orderedJson, SESSION, TOOL_DEFINITIONS, TOOL_KINDS, TOOL_NAMES } from '../../tools/defs/index.ts';
import { checkInput, withSafeText } from '../../tools/defs/validate.ts';

// The pinned hash of the served definitions: update it in the same reviewed commit as any change.
// Checked against the private spec word for word when docs/ is present; a plain clone skips that.
const SPEC = new URL('../../docs/phase-2b.md', import.meta.url);
const NO_SPEC = existsSync(SPEC) ? false : 'docs/phase-2b.md is private and not in this clone';
const PINNED_ETAG ='"sha256-a2962356049b374086c86e473d42df2a9ef9bae17052b6c911bb8b895493cf5b"';

const ORDER = ['get_history', 'list_chats', 'catch_up', 'brief', 'send_message', 'relay', 'ask_carlos', 'add_pending', 'update_pending', 'set_reminder', 'cancel_reminder', 'no_action'];

// One good input per tool (fake ids only).
const GOOD = {
  get_history: { chat_id: 'chat:fake-family', limit: 20, before_id: '3EB0AAAA0001', include_ids: true },
  list_chats: { limit: 10 },
  catch_up: { since: '2026-12-08T13:00:00Z', chat_ids: ['chat:fake-family', 'ref:abcdefghijkl'] },
  brief: { date: '2026-12-09' },
  send_message: { chat_id: 'chat:fake-family', text: 'Fake reply,\nwith a second line\tand a tab.', reply_to_id: '3EB0AAAA0001', urgent: false },
  relay: { from_chat: 'chat:fake-family', message_id: '3EB0AAAA0001', to: 'session:fake-builder' },
  ask_carlos: { question: 'Fake question?', options: ['yes', 'no'], target_chat_id: 'chat:fake-family' },
  add_pending: { summary: 'Fake request', reason_quote: 'a fake reason, quoted' },
  update_pending: { pending_id: 'pend:fake-1', closed_because: 'done' },
  set_reminder: { topic: 'fake topic', due_at: '2026-12-10T13:00:00.000Z', note: 'Fake note' },
  cancel_reminder: { reminder_id: 'rem:fake-1' },
  no_action: { reason: 'Fake chatter.' },
};

describe('the definitions list', () => {
  test('twelve tools, in the order of 5.6, each {name, description, input_schema}', () => {
    assert.deepEqual([...TOOL_NAMES], ORDER);
    assert.deepEqual(TOOL_DEFINITIONS.map((t) => t.name), ORDER);
    for (const t of TOOL_DEFINITIONS) assert.deepEqual(Object.keys(t).sort(), ['description', 'input_schema', 'name'], t.name);
    assert.deepEqual(Object.keys(TOOL_KINDS).sort(), [...ORDER].sort());
  });

  test('frozen all the way down', () => {
    assert.ok(Object.isFrozen(TOOL_DEFINITIONS) && Object.isFrozen(TOOL_NAMES) && Object.isFrozen(TOOL_KINDS));
    const walk = (v, path) => {
      if (v === null || typeof v !== 'object') return;
      assert.ok(Object.isFrozen(v), `${path} is frozen`);
      for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
    };
    walk(TOOL_DEFINITIONS, 'defs');
    assert.throws(() => {
      TOOL_DEFINITIONS[0].description = 'changed';
    }, TypeError);
    assert.throws(() => {
      TOOL_DEFINITIONS[4].input_schema.properties.text.maxLength = 1e6;
    }, TypeError);
  });

  test('every input is a closed object, and every string is bounded', () => {
    const strings = (schema, path) => {
      if (schema === null || typeof schema !== 'object') return;
      if (schema.type === 'object') assert.equal(schema.additionalProperties, false, `${path}: additionalProperties false`);
      if (schema.type === 'string') assert.ok(Number.isInteger(schema.maxLength), `${path}: maxLength`);
      if (schema.type === 'array') assert.ok(Number.isInteger(schema.maxItems), `${path}: maxItems`);
      for (const [k, v] of Object.entries(schema)) strings(v, `${path}.${k}`);
    };
    for (const t of TOOL_DEFINITIONS) {
      assert.equal(t.input_schema.type, 'object', t.name);
      strings(t.input_schema, t.name);
    }
  });

  test('the 5.1 id patterns, exactly', () => {
    assert.equal(CHAT, '^(chat:[a-z0-9]+(-[a-z0-9]+)*|ref:[a-z0-9]{12})$');
    assert.equal(MSG, '^[0-9A-F]{12,40}$');
    assert.equal(SESSION, '^session:[a-z0-9]+(-[a-z0-9]+)*$');
    const p = (tool, field) => TOOL_DEFINITIONS.find((t) => t.name === tool).input_schema.properties[field];
    assert.equal(p('get_history', 'chat_id').pattern, CHAT);
    assert.equal(p('get_history', 'before_id').pattern, MSG);
    assert.equal(p('relay', 'from_chat').pattern, CHAT);
    assert.equal(p('relay', 'message_id').pattern, MSG);
    assert.equal(p('catch_up', 'chat_ids').items.pattern, CHAT);
    assert.equal(p('ask_carlos', 'target_chat_id').pattern, CHAT);
  });

  test("each input's fields follow its row of 5.6's table, and no list is sorted", { skip: NO_SPEC }, () => {
    const spec = readFileSync(SPEC, 'utf8');
    const table = spec.slice(spec.indexOf('### 5.6'), spec.indexOf('**Descriptions**'));
    const rows = Object.fromEntries([...table.matchAll(/^\| [0-9]+ \| `([a-z_]+)` \{(.*?)\} \|/gm)].map((m) => [m[1], [...m[2].matchAll(/`([a-z_]+)`/g)].map((f) => f[1])]));
    assert.deepEqual(Object.keys(rows), ORDER, 'the table lists every tool, in order');
    for (const t of TOOL_DEFINITIONS) {
      const fields = Object.keys(t.input_schema.properties);
      assert.deepEqual(rows[t.name].filter((f) => fields.includes(f)), fields, `${t.name}: the fields in the table's order`);
      assert.deepEqual(fields.filter((f) => t.input_schema.required.includes(f)), [...t.input_schema.required], `${t.name}: required in the same order`);
    }
    assert.deepEqual(Object.keys(TOOL_DEFINITIONS[0]), ['name', 'description', 'input_schema']);
  });

  test("the descriptions carry 5.6's binding text, word for word", { skip: NO_SPEC }, () => {
    const spec = readFileSync(SPEC, 'utf8');
    const section = spec.slice(spec.indexOf('**Descriptions**'), spec.indexOf('### 5.7'));
    const fromSpec = Object.fromEntries([...section.matchAll(/^- `([a-z_]+)`: "(.*)"$/gm)].map((m) => [m[1], m[2]]));
    assert.deepEqual(Object.keys(fromSpec), ORDER, 'the spec lists every tool, in order');
    for (const t of TOOL_DEFINITIONS) assert.equal(t.description, fromSpec[t.name], `${t.name}: change the spec and the definition together`);
  });
});

describe('GET /tools/v1/definitions bytes', () => {
  test('the list as written (no key sorted), computed once, with a pinned ETag', () => {
    assert.ok(Buffer.isBuffer(DEFINITIONS_BODY));
    assert.equal(DEFINITIONS_BODY.toString('utf8'), orderedJson(TOOL_DEFINITIONS));
    assert.equal(DEFINITIONS_BODY.toString('utf8'), JSON.stringify(TOOL_DEFINITIONS), 'the same bytes as plain JSON of the frozen literal');
    assert.notEqual(DEFINITIONS_BODY.toString('utf8'), canonicalJson(TOOL_DEFINITIONS), 'not key-sorted');
    assert.ok(DEFINITIONS_BODY.toString('utf8').startsWith('[{"name":"get_history","description":'));
    assert.deepEqual(JSON.parse(DEFINITIONS_BODY.toString('utf8')), JSON.parse(JSON.stringify(TOOL_DEFINITIONS)));
    assert.equal(DEFINITIONS_ETAG, `"sha256-${createHash('sha256').update(DEFINITIONS_BODY).digest('hex')}"`);
    assert.equal(DEFINITIONS_ETAG, PINNED_ETAG, 'a definition changed: review it, then update PINNED_ETAG');
  });

  test('the fixed serializer keeps the written order and refuses what could move or vanish', () => {
    assert.equal(orderedJson({ b: 1, a: [true, null, 'x', 3, 1], c: { z: 1, y: 2 } }), '{"b":1,"a":[true,null,"x",3,1],"c":{"z":1,"y":2}}');
    for (const bad of [{ 1: 'a' }, { a: undefined }, { a: Infinity }, [undefined], { a: () => 1 }]) assert.throws(() => orderedJson(bad), TypeError);
  });

  test('canonical JSON (for the input hash only) sorts keys and does not depend on their order', () => {
    assert.equal(canonicalJson({ b: 1, a: [true, null, 'x'], c: { z: 1, y: 2 } }), '{"a":[true,null,"x"],"b":1,"c":{"y":2,"z":1}}');
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
    assert.throws(() => canonicalJson({ a: Infinity }), TypeError);
  });

  test('the served schemas stay plain: no validator-only keyword reaches the box', () => {
    assert.ok(!DEFINITIONS_BODY.toString('utf8').includes('safeText'));
    assert.ok(JSON.stringify(withSafeText(TOOL_DEFINITIONS[0].input_schema)).includes('"safeText":true'));
  });
});

describe('the input check (ajv, strict)', () => {
  test('a good input passes for every tool', () => {
    for (const name of ORDER) assert.deepEqual(checkInput(name, GOOD[name]), { ok: true }, name);
  });

  test('required fields, extra keys, types (no coercion), ranges', () => {
    const bad = [
      ['get_history', {}],
      ['get_history', { chat_id: 'chat:fake-family', extra: 1 }],
      ['get_history', { chat_id: 'chat:fake-family', limit: '20' }],
      ['get_history', { chat_id: 'chat:fake-family', limit: 0 }],
      ['get_history', { chat_id: 'chat:fake-family', limit: 51 }],
      ['get_history', { chat_id: 'chat:fake-family', limit: 2.5 }],
      ['get_history', { chat_id: 'chat:fake-family', include_ids: 'true' }],
      ['list_chats', { limit: 20, chat_id: 'chat:fake-family' }],
      ['catch_up', { since: '2026-12-08' }],
      ['catch_up', { since: '2026-12-08T13:00:00Z', chat_ids: [] }],
      ['catch_up', { since: '2026-12-08T13:00:00Z', chat_ids: Array.from({ length: 11 }, (_, i) => `chat:fake-${'abcdefghijk'[i]}`) }],
      ['catch_up', { since: '2026-12-08T13:00:00Z', chat_ids: ['chat:fake-family', 'chat:fake-family'] }],
      ['brief', { date: '09/12/2026' }],
      ['send_message', { chat_id: 'chat:fake-family' }],
      ['send_message', { chat_id: 'chat:fake-family', text: '' }],
      ['send_message', { chat_id: 'chat:fake-family', text: 'x'.repeat(4001) }],
      ['send_message', { chat_id: 'chat:fake-family', text: 'hi', urgent: 1 }],
      ['relay', { from_chat: 'chat:fake-family', message_id: '3EB0AAAA0001' }],
      ['relay', { from_chat: 'chat:fake-family', message_id: '3EB0AAAA0001', to: 'person:fake-partner' }],
      ['ask_carlos', { question: 'Q?', options: ['a', 'b', 'c', 'd', 'e'] }],
      ['ask_carlos', { question: 'Q?', options: ['x'.repeat(61)] }],
      ['ask_carlos', { question: 'x'.repeat(601) }],
      ['add_pending', { summary: 'Fake', reason_quote: 'too short' }],
      ['update_pending', { pending_id: 'pend:fake-1' }],
      ['update_pending', { reason_quote: 'a fake reason, quoted', closed_because: 'done' }],
      ['set_reminder', { topic: 'fake', due_at: '2026-12-10T13:00:00Z' }],
      ['cancel_reminder', { reminder_id: 'pend:fake-1' }],
      ['no_action', { reason: '' }],
      ['no_action', null],
      ['no_action', 'just text'],
      ['no_action', ['reason']],
    ];
    for (const [name, input] of bad) {
      const r = checkInput(name, input);
      assert.equal(r.ok, false, `${name} ${JSON.stringify(input)?.slice(0, 80)}`);
      assert.equal(typeof r.message, 'string');
    }
  });

  test('times need an explicit offset: Z or ±HH:MM', () => {
    for (const t of ['2026-12-10T13:00:00Z', '2026-12-10T13:00Z', '2026-12-10T08:00:00-05:00', '2026-12-10T18:30:00.250+05:30']) {
      assert.equal(checkInput('set_reminder', { topic: 'fake', due_at: t, note: 'Fake' }).ok, true, t);
      assert.equal(checkInput('catch_up', { since: t }).ok, true, t);
    }
    for (const t of ['2026-12-10T13:00:00', '2026-12-10T13:00:00+0500', '2026-12-10T13:00:00+05', '2026-12-10 13:00:00Z', '2026-12-10', '2026-13-10T13:00:00Z', '2026-12-32T13:00:00Z', '2026-12-10T24:00:00Z', '2026-12-10T13:00:00z', '2026-12-10T13:00:00+24:00']) {
      assert.equal(checkInput('set_reminder', { topic: 'fake', due_at: t, note: 'Fake' }).ok, false, t);
      assert.equal(checkInput('catch_up', { since: t }).ok, false, t);
    }
    assert.ok(ISO_TIME.endsWith('(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$'));
  });

  test('the id patterns refuse invented shapes (serialized ids, numbers, other kinds, case)', () => {
    const d = (n) => '5'.repeat(n);
    for (const id of ['chat:Fake', 'chat:', 'chat:fake--family', 'chat:fake-', 'ref:short', 'ref:ABCDEFGHIJKL', `${d(11)}@c.us`, 'person:fake-partner', 'session:fake', 'panel', ' chat:fake']) {
      assert.equal(checkInput('get_history', { chat_id: id }).ok, false, id);
    }
    for (const id of ['3eb0aaaa0001', '3EB0AAAA001', `false_${d(11)}@c.us_3EB0AAAA0001`, '3EB0AAAA0001 ', 'G'.repeat(12), 'A'.repeat(41)]) {
      assert.equal(checkInput('get_history', { chat_id: 'chat:fake-family', before_id: id }).ok, false, id);
    }
    assert.equal(checkInput('send_message', { chat_id: 'panel', text: 'hi' }).ok, true, 'panel is a send target');
    assert.equal(checkInput('relay', { from_chat: 'chat:a', message_id: '3EB0AAAA0001', to: 'session:fake-builder' }).ok, true);
    assert.equal(checkInput('relay', { from_chat: 'panel', message_id: '3EB0AAAA0001', to: 'chat:a' }).ok, false, 'panel is not a source');
  });

  test('every string field refuses hidden characters (tab and line feed pass)', () => {
    // Also: variation selectors (but one U+FE0E/FE0F after a visible character, below), Hangul
    // fillers, the grapheme joiner, Mongolian selectors, unassigned code points and noncharacters.
    const vs = ['\ufe00', '\ufe0d', '\u{e0100}', '\u{e01ef}', '\u115f', '\u1160', '\u3164', '\uffa0', '\u034f', '\u180b', '\u180f', '\u0378', '\u{50000}', '\ufdd0', '\uffff'];
    const hidden = [...vs, '\u0000', '\u0007', '\r', '\u001b', '\u007f', '\u0085', '\u200b', '\u200d', '\u200e', '\u202e', '\u2066', '\u2069', '\ufeff', '\u00ad', '\u{e0041}', '\u{e007f}', '\ue000', '\u{f0000}', '\u2028', '\u2029', '\ud800'];
    let fields = 0;
    for (const t of TOOL_DEFINITIONS) {
      for (const [field, schema] of Object.entries(t.input_schema.properties)) {
        const isString = schema.type === 'string';
        const isList = schema.type === 'array' && schema.items.type === 'string';
        if (!isString && !isList) continue;
        // Only free-text fields can hold one past their pattern; ids are refused by the pattern too.
        for (const ch of hidden) {
          const value = `${isString ? GOOD[t.name][field] ?? 'x'.repeat(12) : (GOOD[t.name][field] ?? ['x'])[0]}`;
          const tainted = `${value.slice(0, 3)}${ch}${value.slice(3)}`;
          const input = { ...GOOD[t.name], [field]: isString ? tainted : [tainted] };
          const r = checkInput(t.name, input);
          assert.equal(r.ok, false, `${t.name}.${field} with U+${ch.codePointAt(0).toString(16)}`);
        }
        fields += 1;
      }
    }
    assert.equal(fields, 24, "every string field of the twelve tools is checked");
    const r = checkInput('send_message', { chat_id: 'chat:fake-family', text: 'a\u202eb' });
    assert.equal(r.message, '/text must not hold hidden characters (control, format, private-use, variation selectors, fillers)');
    assert.equal(checkInput('no_action', { reason: 'Fake\twith a tab\nand a line.' }).ok, true);
  });

  test('emoji pass; text hidden in variation selectors does not', () => {
    const say = (text) => checkInput('send_message', { chat_id: 'chat:fake-family', text }).ok;
    assert.equal(say('Thanks! \u{1f44d}'), true);
    assert.equal(say('I \u2764\ufe0f it, \u263a\ufe0e and 1\ufe0f\u20e3'), true, 'one style selector after a visible character');
    // A payload smuggled as variation selectors after the emoji (one selector per hidden byte).
    const payload = [...Buffer.from('fake hidden words')].map((b) => String.fromCodePoint(b < 16 ? 0xfe00 + b : 0xe0100 + b - 16)).join('');
    assert.equal(say(`Thanks! \u{1f44d}${payload}`), false);
    assert.equal(say('Thanks! \u{1f44d}\ufe0f\ufe0f'), false, 'twice');
    assert.equal(say('Thanks!\ufe0f '), true, 'after a visible character');
    for (const t of ['\ufe0f', 'Thanks! \ufe0f', 'Thanks!\t\ufe0f', 'Thanks!\n\ufe0e', 'a\u0301\ufe0f', 'a\u200b\ufe0f']) assert.equal(say(t), false, JSON.stringify(t));
  });

  test('messages name the path and the rule, never the value', () => {
    const secret = 'fake-value-that-must-not-echo';
    for (const input of [{ chat_id: secret }, { chat_id: 'chat:fake-family', [secret]: 1 }, { chat_id: 'chat:fake-family', limit: secret }]) {
      const r = checkInput('get_history', input);
      assert.equal(r.ok, false);
      assert.ok(!r.message.includes(secret), r.message);
      assert.ok(r.message.length <= 200);
    }
  });
});
