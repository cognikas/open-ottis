// GET /tools/v1/definitions and POST /tools/v1/call: the served bytes and ETag, the named steps in order, the event
// hook, unknown-tool, invalid-input, unavailable, the exact error shape, and one audit entry per call that never
// holds text.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { CALL_STEPS, auditRefusal, inputHash } from '../../tools/audit.ts';
import { NO_EVENTS, STEPS } from '../../tools/call.ts';
import { DEFINITIONS_BODY, DEFINITIONS_ETAG, canonicalJson } from '../../tools/defs/index.ts';
import { TOOL_ERROR_CODES, toolError } from '../../tools/errors.ts';
import { call, EVENT_ID, fakePolicy, HASH_KEY, RAW, startApp, TOOL_USE_ID } from './helpers.js';

const known = (over = {}) => ({ check: async () => ({ ok: true, event: { _id: EVENT_ID }, actor: { kind: 'session', id: 'session:ottis', trust: 'internal-session' }, ...over }) });
const envelope = (name, input, over = {}) => ({ event_id: EVENT_ID, tool_use_id: TOOL_USE_ID, name, input, ...over });
const audits = (t) => t.docs('ottistools_audit').filter((d) => d.type === 'tool.call');

/** The 5.7 shape, exactly: is_error, and content {error, message[, use]} with a known code. */
function assertToolError(json, code, use) {
  assert.deepEqual(Object.keys(json).sort(), ['content', 'is_error']);
  assert.equal(json.is_error, true);
  assert.deepEqual(Object.keys(json.content).sort(), use ? ['error', 'message', 'use'] : ['error', 'message']);
  assert.equal(json.content.error, code);
  assert.ok(TOOL_ERROR_CODES.includes(code));
  assert.equal(typeof json.content.message, 'string');
  assert.ok(json.content.message.length > 0 && json.content.message.length <= 300);
  assert.ok(!/\n\s+at |Error:|node:internal|\.ts:\d/.test(json.content.message), 'no stack trace');
}

describe('GET /tools/v1/definitions', () => {
  test('the loop token gets the canonical bytes with the ETag', async () => {
    const t = await startApp();
    try {
      const r = await t.request({ path: '/tools/v1/definitions', token: RAW.loop });
      assert.equal(r.status, 200);
      assert.equal(r.headers.etag, DEFINITIONS_ETAG);
      assert.match(r.headers['content-type'], /^application\/json/);
      assert.equal(r.text, DEFINITIONS_BODY.toString('utf8'));
      assert.equal(`"sha256-${createHash('sha256').update(r.text, 'utf8').digest('hex')}"`, r.headers.etag);
      assert.equal(JSON.parse(r.text).length, 12);
      assert.equal((await t.request({ path: '/tools/v1/definitions', token: RAW.session })).status, 401, 'loop token only');
    } finally {
      await t.close();
    }
  });
});

describe('POST /tools/v1/call: the steps', () => {
  test("5.2's order, as named steps: token, envelope, event, schema, policy, handler", () => {
    assert.deepEqual([...CALL_STEPS], ['token', 'envelope', 'event', 'schema', 'policy', 'handler']);
    assert.deepEqual(STEPS.map(([name]) => name), CALL_STEPS.slice(1));
  });

  test('until B6 there is no event: every call (reads included) is no-event, before its input is even checked', async () => {
    const t = await startApp();
    try {
      for (const [name, input] of [['get_history', { chat_id: 'chat:fake-family' }], ['send_message', { chat_id: 'chat:fake-family', text: 'Fake' }], ['send_message', { not: 'valid' }]]) {
        const r = await call(t, envelope(name, input));
        assert.equal(r.status, 200);
        assertToolError(r.json, 'no-event');
      }
      assert.equal((await NO_EVENTS.check({})).code, 'no-event');
    } finally {
      await t.close();
    }
  });

  test('an unknown tool is unknown-tool; a broken envelope is a 400 for the loop', async () => {
    const t = await startApp({ events: known() });
    try {
      assertToolError((await call(t, envelope('get_media', {}))).json, 'unknown-tool');
      assertToolError((await call(t, envelope('__proto__', {}))).json, 'unknown-tool');
      for (const body of [{}, [], 'x', envelope('no_action', {}, { event_id: 'evt:bad' }), envelope('no_action', {}, { tool_use_id: 'has space' }), { ...envelope('no_action', {}), extra: 1 }, { event_id: EVENT_ID, tool_use_id: TOOL_USE_ID, name: 'no_action' }]) {
        const r = await call(t, body);
        assert.equal(r.status, 400, JSON.stringify(body));
        assert.deepEqual(Object.keys(r.json).sort(), ['error', 'message']);
        assert.equal(r.json.error, 'bad-request');
      }
    } finally {
      await t.close();
    }
  });

  test('the event hook refuses with its own code (B6: caps, no event, stop)', async () => {
    const t = await startApp({ events: { check: async () => ({ ok: false, code: 'cap-reached' }) } });
    try {
      assertToolError((await call(t, envelope('no_action', { reason: 'Fake.' }))).json, 'cap-reached');
    } finally {
      await t.close();
    }
  });

  test('invalid input is invalid-input with the path and rule (not the value); B6 may replace it', async () => {
    const t = await startApp({ events: known() });
    try {
      const r = await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake \u202e text', extra: 'fake-extra-value' }));
      assertToolError(r.json, 'invalid-input');
      assert.match(r.json.content.message, /^The input is invalid: \/ must NOT have additional properties\.$/);
      const hidden = await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake \u202e text' }));
      assert.equal(hidden.json.content.message, 'The input is invalid: /text must not hold hidden characters (control, format, private-use, variation selectors, fillers).');
    } finally {
      await t.close();
    }
    const stop = toolError('cap-reached', 'One retry was allowed; the event is closed.');
    const t2 = await startApp({ events: { ...known(), inputError: async () => stop } });
    try {
      assert.deepEqual((await call(t2, envelope('no_action', {}))).json, stop);
    } finally {
      await t2.close();
    }
  });

  test('a valid call to a tool not built yet is unavailable: nothing was done', async () => {
    const t = await startApp({ events: known() });
    try {
      for (const [name, input] of [['get_history', { chat_id: 'chat:fake-family' }], ['send_message', { chat_id: 'chat:fake-family', text: 'Fake' }], ['no_action', { reason: 'Fake.' }]]) {
        const r = await call(t, envelope(name, input));
        assertToolError(r.json, 'unavailable');
        assert.match(r.json.content.message, /nothing was done/);
      }
    } finally {
      await t.close();
    }
  });

  test('a handler runs with the event and the live policy; one that throws is unavailable, with no detail', async () => {
    let seen;
    const handlers = {
      no_action: async (ctx) => {
        seen = ctx;
        return { result: { is_error: false, content: { status: 'done' } } };
      },
      send_message: async () => {
        throw new Error('fake failure at /secret/path.ts:12');
      },
    };
    const t = await startApp({ events: known(), handlers });
    const err = console.error;
    console.error = () => undefined;
    try {
      const ok = await call(t, envelope('no_action', { reason: 'Fake.' }));
      assert.deepEqual(ok.json, { is_error: false, content: { status: 'done' } });
      assert.equal(seen.tool, 'no_action');
      assert.equal(seen.eventId, EVENT_ID);
      assert.deepEqual(seen.event, { _id: EVENT_ID });
      assert.equal(seen.policyOk, true);
      assert.equal(seen.caller.kind, 'loop');
      const bad = await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }));
      assertToolError(bad.json, 'unavailable');
      assert.ok(!bad.text.includes('secret') && !bad.text.includes('.ts'));
    } finally {
      console.error = err;
      await t.close();
    }
  });
});

describe('fail closed', () => {
  test('while the policy is unavailable, every action is unavailable; reads and no_action go on (with the last good snapshot)', async () => {
    const policy = fakePolicy(true);
    policy.set({ ok: false });
    const ran = [];
    const handler = async (ctx) => {
      ran.push([ctx.tool, ctx.policyOk, ctx.policy !== null]);
      return { result: { is_error: false, content: { status: 'read' } } };
    };
    const handlers = Object.fromEntries(['get_history', 'list_chats', 'no_action', 'send_message', 'relay', 'ask_carlos', 'add_pending', 'set_reminder', 'catch_up', 'brief'].map((n) => [n, handler]));
    const t = await startApp({ events: known(), handlers, policy });
    try {
      for (const [name, input] of [
        ['send_message', { chat_id: 'chat:fake-family', text: 'Fake' }],
        ['relay', { from_chat: 'chat:fake-family', message_id: '3EB0AAAA0001', to: 'session:fake-builder' }],
        ['ask_carlos', { question: 'Fake?' }],
        ['add_pending', { summary: 'Fake', reason_quote: 'a fake reason, quoted' }],
        ['set_reminder', { topic: 'fake', due_at: '2026-12-10T13:00:00Z', note: 'Fake' }],
        ['catch_up', { since: '2026-12-08T13:00:00Z' }],
        ['brief', { date: '2026-12-09' }],
      ]) {
        const r = await call(t, envelope(name, input));
        assertToolError(r.json, 'unavailable');
        assert.match(r.json.content.message, /policy/);
      }
      assert.deepEqual(ran, [], 'no action handler ran');
      assert.equal((await call(t, envelope('get_history', { chat_id: 'chat:fake-family' }))).json.is_error, false);
      assert.equal((await call(t, envelope('list_chats', {}))).json.is_error, false);
      assert.equal((await call(t, envelope('no_action', { reason: 'Fake.' }))).json.is_error, false);
      assert.deepEqual(ran, [
        ['get_history', false, true],
        ['list_chats', false, true],
        ['no_action', false, true],
      ]);
      policy.set({ ok: true });
      assert.equal((await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }))).json.is_error, false, 'back once it loads');
    } finally {
      await t.close();
    }
  });
});

describe('the audit: one entry per call, never text', () => {
  test('each call that passed the token is audited once, with the 5.8 fields that exist now', async () => {
    const t = await startApp({ events: known(), handlers: { no_action: async () => ({ result: { is_error: false, content: { status: 'done' } }, audit: { verdict: 'allow', ruleId: 'rule:send.ottis-answers', obligations: ['verbatim'], targetChatId: 'chat:fake-family', messageIds: ['3EB0BBBB0001'] } }) } });
    try {
      const input = { reason: 'Fake chatter.' };
      await call(t, envelope('no_action', input));
      await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }));
      await call(t, envelope('get_media', {}));
      await call(t, { broken: true });
      await t.request({ method: 'POST', path: '/tools/v1/call', token: RAW.stranger, headers: { 'content-type': 'application/json' }, body: JSON.stringify(envelope('no_action', input)) });
      const entries = audits(t);
      assert.equal(entries.length, 4, 'the refused token is not a call');
      const [done, unbuilt, unknown, broken] = entries;
      assert.deepEqual({ ...done, _id: undefined, at: undefined }, {
        _id: undefined,
        at: undefined,
        type: 'tool.call',
        eventId: EVENT_ID,
        toolUseId: TOOL_USE_ID,
        tool: 'no_action',
        caller: { tokenId: String(t.keys.loop._id), kind: 'loop' },
        actor: { kind: 'session', id: 'session:ottis', trust: 'internal-session' },
        verdict: 'allow',
        ruleId: 'rule:send.ottis-answers',
        obligations: ['verbatim'],
        outcome: 'ok',
        error: null,
        step: 'handler',
        replay: false,
        targetChatId: 'chat:fake-family',
        messageIds: ['3EB0BBBB0001'],
        inputHash: createHmac('sha256', HASH_KEY).update(canonicalJson(input)).digest('hex'),
      });
      assert.notEqual(done.inputHash, createHash('sha256').update(canonicalJson(input)).digest('hex'), 'keyed, not a plain hash');
      assert.ok(done.at instanceof Date);
      assert.deepEqual([unbuilt.outcome, unbuilt.error, unbuilt.step], ['error', 'unavailable', 'handler']);
      assert.deepEqual([unknown.tool, unknown.error, unknown.step], [null, 'unknown-tool', 'envelope']);
      assert.deepEqual([broken.eventId, broken.error, broken.step], [null, 'bad-request', 'envelope']);
    } finally {
      await t.close();
    }
  });

  test('no message text reaches the audit, whatever the call carried', async () => {
    const t = await startApp({ events: known() });
    const marks = ['Fake private words one', 'fake-unknown-tool-name-two', 'Fake question three?', 'fake reason four, quoted'];
    try {
      await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: marks[0] }));
      await call(t, envelope(marks[1], { text: marks[0] }));
      await call(t, envelope('ask_carlos', { question: marks[2], extra: marks[0] }));
      await call(t, envelope('add_pending', { summary: marks[3], reason_quote: marks[3] }));
      await call(t, { event_id: EVENT_ID, text: marks[0] });
      const all = JSON.stringify(t.docs('ottistools_audit'));
      for (const m of marks) assert.ok(!all.includes(m), m);
      assert.equal(audits(t).length, 5);
    } finally {
      await t.close();
    }
  });

  test("the audit's closed schema refuses text even if a handler tried to put it there", async () => {
    const bad = (over) => auditRefusal({ at: new Date(), type: 'tool.call', eventId: null, toolUseId: null, tool: null, caller: { tokenId: 'fake', kind: 'loop' }, actor: null, verdict: null, ruleId: null, obligations: [], outcome: 'error', error: 'unavailable', step: 'handler', replay: false, targetChatId: null, messageIds: [], inputHash: null, ...over });
    assert.equal(bad({}), null);
    for (const over of [{ text: 'Fake words' }, { targetChatId: 'Fake words' }, { messageIds: ['Fake words'] }, { ruleId: 'Fake words' }, { obligations: ['Fake words'] }, { actor: { kind: 'person', id: 'Fake words', trust: 'external' } }, { error: 'Fake words' }, { inputHash: 'Fake words' }, { at: 'yesterday' }]) {
      assert.notEqual(bad(over), null, JSON.stringify(over));
    }
    const t = await startApp({ events: known(), handlers: { no_action: async () => ({ result: { is_error: false, content: {} }, audit: { targetChatId: 'Fake words in the wrong field' } }) } });
    const err = console.error;
    console.error = () => undefined;
    try {
      await call(t, envelope('no_action', { reason: 'Fake.' }));
      assert.equal(audits(t).length, 0, 'refused by its schema, not written');
    } finally {
      console.error = err;
      await t.close();
    }
    assert.equal(inputHash(undefined, HASH_KEY), null);
    assert.match(inputHash({ b: 1, a: 2 }, HASH_KEY), /^[0-9a-f]{64}$/);
    assert.equal(inputHash({ b: 1, a: 2 }, HASH_KEY), inputHash({ a: 2, b: 1 }, HASH_KEY));
    assert.notEqual(inputHash({ a: 1 }, HASH_KEY), inputHash({ a: 1 }, `${HASH_KEY}x`), 'the key matters');
    for (const key of [undefined, '', 'k'.repeat(31)]) assert.throws(() => inputHash({ a: 1 }, key), TypeError);
  });
});

describe('replays, the policy read once, and a lost audit entry', () => {
  test('a repeated (event_id, tool_use_id) gets its first result back: nothing runs, audited as a replay', async () => {
    const first = { is_error: false, content: { status: 'sent', message_id: '3EB0CCCC0001' } };
    let ran = 0;
    const events = { check: async () => ({ ok: true, replay: first, actor: { kind: 'session', id: 'session:ottis', trust: 'internal-session' } }), inputError: async () => toolError('cap-reached') };
    const t = await startApp({ events, handlers: { send_message: async () => ((ran += 1), { result: { is_error: false, content: {} } }) } });
    try {
      // Even an input that would now fail its schema: the first answer stands.
      const r = await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake', extra: true }));
      assert.deepEqual(r.json, first);
      assert.equal(ran, 0);
      const [entry] = audits(t);
      assert.deepEqual([entry.outcome, entry.error, entry.step, entry.replay, entry.tool], ['ok', null, 'event', true, 'send_message']);
    } finally {
      await t.close();
    }
  });

  test('the policy state is read once per call, by the policy step, and that read is what the handler gets', async () => {
    let reads = 0;
    const policy = fakePolicy(true);
    const state = policy.state;
    policy.state = () => {
      reads += 1;
      // A reload that lands between the policy step and the handler must not change the call.
      const s = state();
      if (reads > 1) return { ...s, ok: false, snapshot: null };
      return s;
    };
    let seen;
    const t = await startApp({ events: known(), policy, handlers: { send_message: async (ctx) => ((seen = [ctx.policyOk, ctx.policy !== null]), { result: { is_error: false, content: {} } }) } });
    try {
      await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }));
      assert.equal(reads, 1);
      assert.deepEqual(seen, [true, true]);
    } finally {
      await t.close();
    }
  });

  test('an audit entry that cannot be written after a handler ran raises tools.audit-failed (critical); before one ran, it does not', async () => {
    const lost = async () => 'failed';
    const t = await startApp({ events: known(), audit: lost, handlers: { no_action: async () => ({ result: { is_error: false, content: {} } }), send_message: async () => { throw new Error('fake'); } } });
    const err = console.error;
    console.error = () => undefined;
    try {
      await call(t, envelope('no_action', { reason: 'Fake.' }));
      await call(t, envelope('send_message', { chat_id: 'chat:fake-family', text: 'Fake' }));
      await call(t, envelope('get_history', { chat_id: 'chat:fake-family' }));
      await call(t, envelope('get_media', {}));
    } finally {
      console.error = err;
      await t.close();
    }
    const alerts = t.docs('ottismanager_alerts').filter((a) => a.type === 'tools.audit-failed');
    assert.deepEqual(alerts.map((a) => [a.severity, a.ids.code, a.ids.tokenId]), [
      ['critical', 'no_action', String(t.keys.loop._id)],
      ['critical', 'send_message', String(t.keys.loop._id)],
    ]);
  });

  test('an audit key that cannot be read leaves the hash out, and the call is still answered and audited', async () => {
    const t = await startApp({ events: known(), hashKey: () => { throw new Error('fake: no key'); } });
    const err = console.error;
    console.error = () => undefined;
    try {
      assertToolError((await call(t, envelope('no_action', { reason: 'Fake.' }))).json, 'unavailable');
      assert.equal(audits(t)[0].inputHash, null);
    } finally {
      console.error = err;
      await t.close();
    }
  });
});
