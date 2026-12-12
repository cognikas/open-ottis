// The box client against a fake box server on 127.0.0.1 (docs/phase-2b.md §8, §15): fallback, health, settings, errors, the 30k budget,
// and nothing logged or returned that carries the key, an address, the prompt or the answer.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FAKE_KEY, MARK, closedUrl, countTokens, fakeBox, input, isPing, keyFile, makeClient, message, sendJson } from './helpers.js';

const HEALTH = 'GET /health';
const COUNT = 'POST /v1/messages/count_tokens';
const MESSAGES = 'POST /v1/messages';

/** A fake box and a key file, closed after the test. */
async function setup(t, overrides) {
  const box = await fakeBox(overrides);
  const key = keyFile();
  t.after(async () => {
    await box.close();
    key.remove();
  });
  return { box, key };
}

describe('the address fallback', () => {
  test('LAN refused: Tailscale, once, for /health, the count and the call', async (t) => {
    const { box, key } = await setup(t);
    const lan = await closedUrl();
    const { client, logs } = makeClient({ lan, tailscale: box.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.equal(r.ok, true);
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES]);
    const call = logs.find((e) => e.event === 'box.call');
    assert.equal(call.address, 'tailscale');
    assert.equal(call.fallback, true);
    assert.equal(logs.find((e) => e.event === 'box.health').address, 'tailscale');
  });

  test('LAN connect timeout (no DNS answer): Tailscale', async (t) => {
    const { box, key } = await setup(t);
    const port = new URL(await closedUrl()).port;
    // "localhost" goes through the lookup, which never answers; 127.0.0.1 never does.
    const lookup = (host, opts, cb) => {
      if (host === 'localhost') return;
      dns.lookup(host, opts, cb);
    };
    const { client, logs } = makeClient({ lan: `http://localhost:${port}/`, tailscale: box.url, key: key.file, lookup, timeoutsMs: { connect: 100 } });
    const r = await client.call(input('loop'));
    assert.equal(r.ok, true);
    assert.equal(box.messages().length, 1);
    assert.equal(logs.find((e) => e.event === 'box.health').fallback, true);
    assert.equal(logs.find((e) => e.event === 'box.call').address, 'tailscale');
  });

  test('a 5xx from the LAN is final: no fallback', async (t) => {
    const { box: lanBox, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 500, { error: { code: 500, message: 'fake', type: 'server_error' } }) });
    const { box: tsBox } = await setup(t);
    const { client } = makeClient({ lan: lanBox.url, tailscale: tsBox.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.ok, r.code, r.status], [false, 'box-error', 500]);
    assert.equal(lanBox.messages().length, 1);
    assert.deepEqual(tsBox.requests, [], 'Tailscale never asked');
  });

  test('the connection broke after the request was sent: no fallback', async (t) => {
    const { box: lanBox, key } = await setup(t, { [MESSAGES]: (req) => req.socket.destroy() });
    const { box: tsBox } = await setup(t);
    const { client } = makeClient({ lan: lanBox.url, tailscale: tsBox.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'box-unavailable', 'network']);
    assert.equal(lanBox.messages().length, 1);
    assert.deepEqual(tsBox.requests, []);
  });

  test('a timeout after the request was sent: no fallback, and the lease is kept until it expires', async (t) => {
    let release;
    const held = new Promise((r) => {
      release = r;
    });
    const { box: lanBox, key } = await setup(t, {
      [MESSAGES]: async (req, res) => {
        await held;
        res.destroy();
      },
    });
    t.after(() => release());
    const { box: tsBox } = await setup(t);
    const { client, state, clock, logs } = makeClient({ lan: lanBox.url, tailscale: tsBox.url, key: key.file, timeoutsMs: { loop: 1500 } });
    const start = clock.now();
    const t0 = Date.now();
    const r = await client.call(input('loop'));
    assert.ok(Date.now() - t0 < 10_000, 'the shortened timeout applies');
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'box-unavailable', 'timeout']);
    assert.equal(lanBox.messages().length, 1);
    assert.deepEqual(tsBox.requests, []);
    const slot = state.doc('slot:ottis');
    assert.notEqual(slot.callId, null, 'not released: the box may still be generating');
    assert.equal(slot.until.getTime(), start + 1500 + 5000);
    assert.equal(logs.find((e) => e.event === 'box.call').lease_kept, true);
  });

  test('both refused: unavailable, counted as a fault', async (t) => {
    const key = keyFile();
    t.after(key.remove);
    const { client } = makeClient({ lan: await closedUrl(), tailscale: await closedUrl(), key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'box-unavailable', 'health']);
    assert.deepEqual(await client.status(), { paused: false, failures: 1, cause: null });
  });

  test('Tailscale alone works', async (t) => {
    const { box, key } = await setup(t);
    const { client, logs } = makeClient({ tailscale: box.url, key: key.file });
    assert.equal((await client.call(input('summary'))).ok, true);
    assert.equal(logs.find((e) => e.event === 'box.call').fallback, false);
  });
});

describe('/health', () => {
  test('before the first call, not before the next; again after a fault; never with the key', async (t) => {
    let fail = false;
    const { box, key } = await setup(t, {
      [MESSAGES]: (req, res) => (fail ? sendJson(res, 503, { error: { code: 503, message: 'fake', type: 'unavailable_error' } }) : sendJson(res, 200, message())),
    });
    const { client } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('loop'));
    await client.call(input('loop'));
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES, MESSAGES]);
    fail = true;
    assert.equal((await client.call(input('loop'))).code, 'box-error');
    fail = false;
    assert.equal((await client.call(input('loop'))).ok, true);
    assert.deepEqual(box.paths().slice(4), [MESSAGES, HEALTH, MESSAGES]);
    for (const r of box.requests.filter((x) => x.path === '/health')) assert.equal(r.headers['x-api-key'], undefined);
  });

  test('a failed check (still loading) counts, and nothing else is sent', async (t) => {
    const { box, key } = await setup(t, { [HEALTH]: (req, res) => sendJson(res, 503, { error: { code: 503, message: 'Loading model', type: 'unavailable_error' } }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.ok, r.code, r.reason], [false, 'box-unavailable', 'health']);
    assert.deepEqual(box.paths(), [HEALTH]);
    assert.equal((await client.status()).failures, 1);
  });

  test('a 200 that is not {"status":"ok"} is a failed check', async (t) => {
    const { box, key } = await setup(t, { [HEALTH]: (req, res) => sendJson(res, 200, { status: 'loading' }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    assert.equal((await client.call(input('loop'))).reason, 'health');
  });

  test("another client's fault (shared in Mongo) makes this one check first", async (t) => {
    const { box, key } = await setup(t);
    const first = makeClient({ lan: box.url, key: key.file });
    await first.client.call(input('loop'));
    await first.state.findOneAndUpdate({ _id: 'health' }, { $inc: { failures: 1 } }, { upsert: true, returnDocument: 'after' });
    await first.client.call(input('loop'));
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES, HEALTH, MESSAGES]);
    assert.equal((await first.client.status()).failures, 0, 'the success reset the count');
  });
});

describe('the settings sent', () => {
  test('per kind, with the key and the API version; nothing else', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({ lan: box.url, key: key.file });
    for (const kind of ['loop', 'loop-fallback', 'summary']) assert.equal((await client.call(input(kind))).ok, true, kind);
    assert.equal((await client.call(input('summary', { tools: undefined }))).ok, true);
    const [loop, fallback, summary, bare] = box.messages();
    for (const r of [loop, fallback, summary, bare]) {
      assert.equal(r.headers['x-api-key'], FAKE_KEY);
      assert.equal(r.headers['anthropic-version'], '2023-06-01');
      assert.equal(r.headers['content-type'], 'application/json');
      assert.equal(r.body.model, 'local-coder');
      assert.equal('thinking' in r.body, false);
      assert.equal('chat_template_kwargs' in r.body, false);
    }
    const settings = (b) => ({ effort: b.output_config.effort, max_tokens: b.max_tokens, temperature: b.temperature, top_p: b.top_p, top_k: b.top_k, tool_choice: b.tool_choice });
    assert.deepEqual(settings(loop.body), { effort: 'low', max_tokens: 4096, temperature: undefined, top_p: undefined, top_k: undefined, tool_choice: { type: 'auto' } });
    assert.deepEqual(settings(fallback.body), { effort: 'none', max_tokens: 1024, temperature: 0.7, top_p: 0.8, top_k: 20, tool_choice: { type: 'auto' } });
    assert.deepEqual(settings(summary.body), { effort: 'low', max_tokens: 4096, temperature: undefined, top_p: undefined, top_k: undefined, tool_choice: { type: 'auto' } });
    assert.equal('tool_choice' in bare.body, false);
    assert.equal('tools' in bare.body, false);
    assert.deepEqual(Object.keys(fallback.body).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system', 'temperature', 'tool_choice', 'tools', 'top_k', 'top_p']);
    for (const r of box.requests.filter((x) => x.path === '/v1/messages/count_tokens')) assert.equal(r.headers['x-api-key'], FAKE_KEY);
  });

  test('forbidden fields are refused before anything is sent, and are not box faults', async (t) => {
    const { box, key } = await setup(t);
    const { client, logs } = makeClient({ lan: box.url, key: key.file });
    for (const [field, value] of [
      ['thinking', { type: 'disabled' }],
      ['chat_template_kwargs', { enable_thinking: false }],
      ['output_config', { effort: 'medium' }],
      ['max_tokens', 8000],
    ]) {
      const r = await client.call({ ...input('loop'), [field]: value });
      assert.deepEqual(r, { ok: false, code: 'invalid-request', kind: 'loop', reason: `field-not-allowed:${field}` });
    }
    assert.deepEqual((await client.call({ ...input('loop'), kind: 'medium' })).code, 'invalid-request');
    assert.deepEqual(box.requests, [], 'not even /health');
    assert.equal((await client.status()).failures, 0);
    assert.ok(logs.every((e) => e.event === 'box.call' && e.code === 'invalid-request'));
  });

  test('the answer comes back as returned: content blocks (thinking included), stop reason, usage, the wait', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({ lan: box.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'loop');
    assert.equal(r.stopReason, 'tool_use');
    assert.deepEqual(r.content, message().content);
    assert.deepEqual(r.usage, { inputTokens: 235, outputTokens: 86, cacheReadInputTokens: 2200 });
    assert.equal(typeof r.latencyMs, 'number');
    assert.equal(typeof r.waitedMs, 'number');
  });
});

describe('errors from the box, and whose fault they are', () => {
  const boxFaults = [
    ['OpenAI shape, 500', 500, { error: { code: 500, message: MARK.boxMessage, type: 'server_error' } }, 'server_error'],
    ['Anthropic shape, 529', 529, { type: 'error', error: { type: 'overloaded_error', message: MARK.boxMessage } }, 'overloaded_error'],
    ['Anthropic shape with a 200', 200, { type: 'error', error: { type: 'api_error', message: MARK.boxMessage } }, 'api_error'],
    ['OpenAI shape with a 200', 200, { error: { code: 500, message: MARK.boxMessage, type: 'server_error' } }, 'server_error'],
    ['a 502 that is not JSON', 502, `<html>${MARK.boxMessage}</html>`, undefined],
    ['an odd error type', 500, { error: { type: `Not A Type ${MARK.boxMessage}` } }, undefined],
  ];
  for (const [name, status, body, errorType] of boxFaults) {
    test(`${name}: box-error, a box fault (counted), the message never kept`, async (t) => {
      const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, status, body) });
      const { client, logs } = makeClient({ lan: box.url, key: key.file });
      const r = await client.call(input('loop'));
      const want = { ok: false, code: 'box-error', kind: 'loop', reason: 'error-response', status };
      if (errorType) want.errorType = errorType;
      assert.deepEqual({ ...r, latencyMs: undefined, waitedMs: undefined }, { ...want, latencyMs: undefined, waitedMs: undefined });
      assert.equal((await client.status()).failures, 1);
      assert.ok(!JSON.stringify([r, logs]).includes(MARK.boxMessage));
    });
  }

  for (const status of [400, 404, 413, 422]) {
    test(`a ${status} (the request's fault): this call fails, the count is untouched`, async (t) => {
      const body = { error: { code: status, message: `reasoning_effort "medium" is not supported ${MARK.boxMessage}`, type: 'invalid_request_error' } };
      const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, status, body) });
      const { client, logs, alerts } = makeClient({ lan: box.url, key: key.file });
      for (let n = 0; n < 4; n++) {
        const r = await client.call(input('loop'));
        assert.deepEqual([r.code, r.reason, r.status, r.errorType], ['box-error', 'rejected', status, 'invalid_request_error']);
      }
      assert.deepEqual(await client.status(), { paused: false, failures: 0, cause: null });
      assert.deepEqual(alerts, []);
      assert.ok(!JSON.stringify(logs).includes(MARK.boxMessage));
    });
  }

  for (const status of [401, 403]) {
    test(`a ${status}: an auth fault, paused at once`, async (t) => {
      const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, status, { error: { message: `Invalid API Key ${MARK.boxMessage}`, type: 'authentication_error', code: status } }) });
      const { client, alerts } = makeClient({ lan: box.url, key: key.file });
      const r = await client.call(input('loop'));
      assert.deepEqual([r.code, r.reason, r.status], ['box-error', 'auth', status]);
      assert.deepEqual(await client.status(), { paused: true, failures: 0, cause: 'auth' });
      assert.deepEqual(alerts, [{ type: 'box.paused', ids: { code: 'auth' } }]);
      assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-paused', kind: 'loop', reason: 'auth' });
    });
  }

  test('a 200 that is not a message: box-error, malformed, counted', async (t) => {
    for (const body of [{ content: 'text', stop_reason: 'end_turn' }, { content: [{ text: 'no type' }], stop_reason: 'end_turn' }, { content: [], stop_reason: 'weird' }, 'not json']) {
      const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 200, body) });
      const { client } = makeClient({ lan: box.url, key: key.file });
      const r = await client.call(input('loop'));
      assert.deepEqual([r.code, r.reason], ['box-error', 'malformed'], JSON.stringify(body));
      assert.equal((await client.status()).failures, 1);
    }
  });

  test('an answer over 1 MiB: box-error, too big, counted', async (t) => {
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 200, message({ content: [{ type: 'text', text: 'x'.repeat(1_100_000) }] })) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason], ['box-error', 'too-big']);
    assert.equal((await client.status()).failures, 1);
  });
});

describe('a max_tokens stop', () => {
  test('is a failed turn: max-tokens, no content; the box is fine, so the count resets', async (t) => {
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 200, message({ stop_reason: 'max_tokens' })) });
    const { client, state, logs } = makeClient({ lan: box.url, key: key.file });
    await state.findOneAndUpdate({ _id: 'health' }, { $inc: { failures: 2 } }, { upsert: true, returnDocument: 'after' });
    const r = await client.call(input('loop'));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'max-tokens');
    assert.equal('content' in r, false);
    assert.deepEqual(r.usage, { inputTokens: 235, outputTokens: 86, cacheReadInputTokens: 2200 });
    assert.equal((await client.status()).failures, 0);
    assert.equal(logs.at(-1).stop_reason, 'max_tokens');
  });
});

describe('the prompt budget', () => {
  const withText = (text, extra = {}) => input('summary', { messages: [{ role: 'user', content: text }], ...extra });

  test('the tools and system prefix is counted once and cached; a small call is not counted', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('summary'));
    await client.call(input('loop'));
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES, MESSAGES]);
    const prefix = box.requests[1].body;
    assert.deepEqual(Object.keys(prefix), ['model', 'tools', 'system', 'messages']);
    assert.ok(isPing(prefix), 'the prefix, with one short message');
    await client.call(input('loop', { system: 'another fake system text' }));
    assert.deepEqual(box.paths().slice(4), [COUNT, MESSAGES], 'a new prefix is counted');
  });

  test('digits under 60k characters (a token a character): counted in full, refused over 30k', async (t) => {
    const { box, key } = await setup(t, { [COUNT]: countTokens({ call: 40_001 }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    const text = '5'.repeat(40_000);
    assert.ok(text.length < 60_000);
    const r = await client.call(withText(text));
    assert.deepEqual([r.ok, r.code, r.reason, r.promptTokens], [false, 'too-large', 'tokens', 40_001]);
    assert.deepEqual(box.paths(), [HEALTH, COUNT, COUNT], 'the prefix, then the whole call; never sent');
    assert.equal(box.requests[2].body.messages[0].content, text);
  });

  test('emoji and combining marks under 60k characters: counted in full', async (t) => {
    for (const text of ['\u{1F600}'.repeat(14_000), 'é'.repeat(10_000)]) {
      const { box, key } = await setup(t, { [COUNT]: countTokens({ call: 31_000 }) });
      const { client } = makeClient({ lan: box.url, key: key.file });
      assert.ok(text.length < 60_000);
      const r = await client.call(withText(text));
      assert.deepEqual([r.code, r.reason], ['too-large', 'tokens']);
      assert.deepEqual(box.paths(), [HEALTH, COUNT, COUNT]);
    }
  });

  test('counted at 30k tokens or under: the call goes', async (t) => {
    const { box, key } = await setup(t, { [COUNT]: countTokens({ call: 30_000 }) });
    const { client, logs } = makeClient({ lan: box.url, key: key.file });
    assert.equal((await client.call(withText('5'.repeat(40_000)))).ok, true);
    assert.deepEqual(box.paths(), [HEALTH, COUNT, COUNT, MESSAGES]);
    assert.equal(logs.find((e) => e.event === 'box.call').prompt_tokens, 30_000);
  });

  test('prefix tokens + message bytes within 30k: no full count', async (t) => {
    const { box, key } = await setup(t, { [COUNT]: countTokens({ prefix: 2403 }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    assert.equal((await client.call(withText('word '.repeat(5000)))).ok, true);
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES]);
  });

  test('a prefix over 30k by itself: refused, never sent', async (t) => {
    const { box, key } = await setup(t, { [COUNT]: countTokens({ prefix: 30_001 }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    const r = await client.call(input('loop'));
    assert.deepEqual([r.code, r.reason, r.promptTokens], ['too-large', 'tokens', 30_001]);
    assert.deepEqual(box.paths(), [HEALTH, COUNT]);
  });

  test('count_tokens missing or malformed: fails closed, never sent; only a malformed answer is the box fault', async (t) => {
    const cases = [
      [undefined, 0], // 404: the endpoint is missing, a request the box refuses
      [(req, res) => sendJson(res, 200, {}), 1],
      [(req, res) => sendJson(res, 200, { input_tokens: -1 }), 1],
      [(req, res) => sendJson(res, 200, { input_tokens: 1.5 }), 1],
    ];
    for (const [handler, failures] of cases) {
      const { box, key } = await setup(t);
      if (handler) box.handlers[COUNT] = handler;
      else delete box.handlers[COUNT];
      const { client } = makeClient({ lan: box.url, key: key.file });
      const r = await client.call(input('loop'));
      assert.deepEqual([r.ok, r.code, r.reason], [false, 'box-error', 'count-tokens']);
      assert.equal(box.messages().length, 0);
      assert.equal((await client.status()).failures, failures);
    }
  });

  test('over 240k characters: refused with no request at all', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({ lan: box.url, key: key.file });
    const r = await client.call(withText('word '.repeat(50_000)));
    assert.deepEqual([r.code, r.reason], ['too-large', 'chars']);
    assert.deepEqual(box.requests, []);
  });
});

describe('the key', () => {
  test('read on every call: a new key is used at once', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('loop'));
    key.write('another-fake-key');
    await client.call(input('loop'));
    assert.deepEqual(box.messages().map((r) => r.headers['x-api-key']), [FAKE_KEY, 'another-fake-key']);
  });

  test('missing, malformed, too big or not a file: an auth pause at once, nothing sent, one alert', async (t) => {
    const { box, key } = await setup(t);
    const dir = mkdtempSync(join(tmpdir(), 'ottis-box-dir-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const cases = [
      ['missing', `${key.file}.missing`, null],
      ['unset (the compose secret, absent here)', undefined, null],
      ['malformed', key.file, 'fake key'],
      ['too big', key.file, 'k'.repeat(5000)],
      ['a directory', dir, null],
    ];
    for (const [name, file, content] of cases) {
      if (content !== null) key.write(content);
      const { client, alerts } = makeClient({ lan: box.url, key: file });
      assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-unavailable', kind: 'loop', reason: 'key' }, name);
      assert.deepEqual(await client.status(), { paused: true, failures: 0, cause: 'auth' }, name);
      assert.deepEqual(alerts, [{ type: 'box.paused', ids: { code: 'auth' } }], name);
      assert.deepEqual(await client.call(input('loop')), { ok: false, code: 'box-paused', kind: 'loop', reason: 'auth' }, name);
    }
    assert.deepEqual(box.requests, []);
  });
});

describe('what is logged and returned', () => {
  test('per call: model, kind, effort, stop_reason, tokens, timings, latency', async (t) => {
    const { box, key } = await setup(t);
    const { client, logs } = makeClient({ lan: box.url, key: key.file });
    await client.call(input('loop-fallback'));
    const call = logs.find((e) => e.event === 'box.call');
    assert.deepEqual(
      { ...call, latency_ms: typeof call.latency_ms, total_ms: typeof call.total_ms, waited_ms: typeof call.waited_ms },
      {
        event: 'box.call',
        holder: 'tools',
        kind: 'loop-fallback',
        model: 'local-coder',
        effort: 'none',
        ok: true,
        status: 200,
        address: 'lan',
        fallback: false,
        stop_reason: 'tool_use',
        input_tokens: 235,
        output_tokens: 86,
        cache_read_input_tokens: 2200,
        timings: { prompt_n: 235, cache_n: 2200, prompt_ms: 250.5, predicted_per_second: 58.2, draft_n: 40 },
        latency_ms: 'number',
        waited_ms: 'number',
        total_ms: 'number',
      },
    );
  });

  test('never the key, an address, the prompt, the tool inputs or the answer: in any log line or error', async (t) => {
    // The broken connection comes last: it keeps the lease, which would hold the calls after it.
    const responses = [
      (req, res) => sendJson(res, 200, message()),
      (req, res) => sendJson(res, 500, { error: { code: 500, message: `${MARK.boxMessage} ${MARK.event}`, type: 'server_error' } }),
      (req, res) => sendJson(res, 200, message({ stop_reason: 'max_tokens' })),
      (req, res) => sendJson(res, 200, { content: MARK.answer }),
      (req, res) => sendJson(res, 400, { error: { code: 400, message: `${MARK.boxMessage} ${MARK.system}`, type: 'invalid_request_error' } }),
      (req) => req.socket.destroy(),
    ];
    let i = 0;
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => responses[i++ % responses.length](req, res) });
    const lan = await closedUrl();
    const { client, logs, alerts } = makeClient({ lan, tailscale: box.url, key: key.file });
    const results = [];
    for (let n = 0; n < responses.length; n++) {
      results.push(await client.call(input(['loop', 'loop-fallback', 'summary'][n % 3])));
      await client.probe();
    }
    results.push(await client.call({ ...input('loop'), thinking: { type: 'enabled' } }));
    box.handlers[COUNT] = countTokens({ call: 40_000 });
    results.push(await client.call(input('summary', { messages: [{ role: 'user', content: `${MARK.event} ${'5'.repeat(40_000)}` }] })));
    key.remove();
    results.push(await client.call(input('loop')));

    assert.ok(logs.length >= responses.length);
    const errors = results.filter((r) => !r.ok);
    assert.ok(errors.length >= 7);
    const seen = JSON.stringify([logs, alerts, errors]);
    const lanPort = new URL(lan).port;
    for (const secret of [FAKE_KEY, ...Object.values(MARK), '127.0.0.1', 'localhost', `:${box.port}`, `:${lanPort}`, 'fake event text', 'fake thought', 'ottis-box-test']) {
      assert.ok(!seen.includes(secret), `leaked: ${secret === FAKE_KEY ? 'the key' : secret}`);
    }
    // Every logged value is a number, a boolean, a short word, or the timings.
    for (const e of logs) {
      for (const [k, v] of Object.entries(e)) {
        if (k === 'timings') assert.ok(Object.values(v).every((x) => typeof x === 'number'));
        else assert.ok(['number', 'boolean'].includes(typeof v) || (typeof v === 'string' && /^[a-z0-9_.:-]{1,60}$/i.test(v)), `${k}=${v}`);
      }
    }
    // An ok result carries the answer by design; nothing else does.
    assert.ok(results.filter((r) => r.ok).every((r) => JSON.stringify(r).includes(MARK.answer)));
  });

  test('a logger or an alert that throws never breaks a call', async (t) => {
    const { box, key } = await setup(t);
    const { client } = makeClient({
      lan: box.url,
      key: key.file,
      log: () => {
        throw new Error('broken logger');
      },
      raiseAlert: () => {
        throw new Error('broken alerts');
      },
    });
    assert.equal((await client.call(input('loop'))).ok, true);
  });

  test('a failed call is a single request (no hidden retry)', async (t) => {
    const { box, key } = await setup(t, { [MESSAGES]: (req, res) => sendJson(res, 503, { error: { code: 503, message: 'busy', type: 'unavailable_error' } }) });
    const { client } = makeClient({ lan: box.url, key: key.file });
    assert.equal((await client.call(input('loop'))).code, 'box-error');
    // The client does no work after call() returns but the probe timer, held here.
    assert.deepEqual(box.paths(), [HEALTH, COUNT, MESSAGES]);
  });
});

describe('the test factory', () => {
  test('refuses a bad setup, naming no value', () => {
    const ok = { lan: 'http://127.0.0.1:9/' };
    assert.throws(() => makeClient({ ...ok, holder: 'Bad Holder' }), TypeError);
    assert.throws(() => makeClient({ ...ok, boxState: {} }), /box_state/);
    assert.throws(() => makeClient({ ...ok, raiseAlert: 'no' }), TypeError);
    assert.throws(() => makeClient({ ...ok, timeoutsMs: { loop: 120_000 } }), /shorten/);
    assert.throws(() => makeClient({ ...ok, timeoutsMs: { lease: 1 } }), /not a timeout/);
    assert.throws(() => makeClient({ lan: 'http://fakeuser:fakepass@127.0.0.1:9/' }), (e) => e.name === 'BoxConfigError' && !e.message.includes('fakepass'));
    assert.throws(() => makeClient({ lan: 'http://fakebox.lan:9/' }), (e) => e.name === 'BoxConfigError' && !e.message.includes('fakebox'));
    assert.throws(() => makeClient({}), (e) => e.name === 'BoxConfigError');
  });
});

