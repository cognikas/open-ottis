// The box client's settings and setup (docs/phase-2b.md §8; docs/box-spike.md §5): the frozen table per kind, forbidden fields,
// address validation, the key file. Offline.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import * as box from '../../harness/box/index.js';
import { KINDS, MODEL, assertSafeBody, buildRequest, countBody } from '../../harness/box/settings.js';
import { BoxConfigError, DOCKER_KEY_FILE, parseBoxUrl, readBoxConfig, readKey } from '../../harness/box/config.js';
import { createBoxClientForTests } from '../../harness/box/testing.js';
import { dirname } from 'node:path';
import { FAKE_KEY, input, keyFile } from './helpers.js';

describe('the settings table', () => {
  test('three kinds, exactly the spec rows, frozen', () => {
    assert.deepEqual(Object.keys(KINDS), ['loop', 'loop-fallback', 'summary']);
    assert.deepEqual({ ...KINDS.loop }, { effort: 'low', maxTokens: 4096, sampling: null, timeoutMs: 90_000 });
    assert.deepEqual({ ...KINDS['loop-fallback'], sampling: { ...KINDS['loop-fallback'].sampling } }, {
      effort: 'none',
      maxTokens: 1024,
      sampling: { temperature: 0.7, top_p: 0.8, top_k: 20 },
      timeoutMs: 60_000,
    });
    assert.deepEqual({ ...KINDS.summary }, { effort: 'low', maxTokens: 4096, sampling: null, timeoutMs: 90_000 });
    assert.ok(Object.isFrozen(KINDS) && Object.isFrozen(KINDS.loop) && Object.isFrozen(KINDS['loop-fallback'].sampling));
    assert.throws(() => {
      KINDS.loop.effort = 'medium';
    }, TypeError);
    assert.equal(KINDS.loop.effort, 'low');
  });

  test('the package exports what index.d.ts declares', () => {
    assert.deepEqual(Object.keys(box).sort(), ['BOX_ERROR_CODES', 'BOX_KINDS', 'BOX_MODEL', 'BoxConfigError', 'DOCKER_KEY_FILE', 'MAX_PROMPT_TOKENS', 'createBoxClient']);
    assert.deepEqual(box.BOX_KINDS, ['loop', 'loop-fallback', 'summary']);
    assert.deepEqual(box.BOX_ERROR_CODES, ['box-busy', 'box-paused', 'box-unavailable', 'box-error', 'max-tokens', 'too-large', 'invalid-request']);
    assert.equal(box.BOX_MODEL, 'local-coder');
    assert.equal(box.MAX_PROMPT_TOKENS, 30_000);
    assert.equal(box.DOCKER_KEY_FILE, '/run/secrets/box_key');
  });
});

describe('buildRequest', () => {
  test('loop: effort low, 4096, tool_choice auto, the server default sampling', () => {
    const r = buildRequest(input('loop'));
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.body).sort(), ['max_tokens', 'messages', 'model', 'output_config', 'system', 'tool_choice', 'tools']);
    assert.equal(r.body.model, MODEL);
    assert.equal(r.body.max_tokens, 4096);
    assert.deepEqual(r.body.output_config, { effort: 'low' });
    assert.deepEqual(r.body.tool_choice, { type: 'auto' });
    assert.equal(r.text, JSON.stringify(r.body));
  });

  test('loop-fallback: effort none, 1024, temperature 0.7, top_p 0.8, top_k 20', () => {
    const r = buildRequest(input('loop-fallback'));
    assert.equal(r.ok, true);
    assert.deepEqual(r.body.output_config, { effort: 'none' });
    assert.equal(r.body.max_tokens, 1024);
    assert.equal(r.body.temperature, 0.7);
    assert.equal(r.body.top_p, 0.8);
    assert.equal(r.body.top_k, 20);
  });

  test('summary without tools: no tools and no tool_choice', () => {
    const r = buildRequest(input('summary', { tools: undefined }));
    assert.equal(r.ok, true);
    assert.equal('tools' in r.body, false);
    assert.equal('tool_choice' in r.body, false);
    assert.deepEqual(r.body.output_config, { effort: 'low' });
    assert.equal(r.body.max_tokens, 4096);
    const empty = buildRequest(input('summary', { tools: [] }));
    assert.equal('tool_choice' in empty.body, false);
  });

  test('a field the box must not get is refused, named, never echoed', () => {
    const cases = {
      thinking: { type: 'disabled' },
      chat_template_kwargs: { enable_thinking: false },
      output_config: { effort: 'medium' },
      effort: 'medium',
      reasoning_effort: 'medium',
      max_tokens: 99999,
      temperature: 1,
      top_p: 1,
      top_k: 1,
      tool_choice: { type: 'any' },
      model: 'another-model',
      stream: true,
      metadata: { user_id: 'fake' },
      stop_sequences: ['fake'],
    };
    for (const [field, value] of Object.entries(cases)) {
      const r = buildRequest({ ...input('loop'), [field]: value });
      assert.deepEqual(r, { ok: false, code: 'invalid-request', reason: `field-not-allowed:${field}` }, field);
    }
  });

  test('"medium" cannot be asked for: there is no kind or field that sets an effort', () => {
    for (const kind of ['medium', 'high', 'xhigh', 'default', '', undefined]) {
      assert.deepEqual(buildRequest({ ...input('loop'), kind }), { ok: false, code: 'invalid-request', reason: 'kind' }, String(kind));
    }
    assert.equal(buildRequest({ ...input('loop'), kind: 'toString' }).reason, 'kind');
    assert.equal(buildRequest({ ...input('loop'), kind: '__proto__' }).reason, 'kind');
  });

  test('assertSafeBody: the backstop refuses medium, thinking, chat_template_kwargs and any tool_choice but auto', () => {
    const good = buildRequest(input('loop')).body;
    assert.equal(assertSafeBody(good), true);
    const bad = [
      { ...good, output_config: { effort: 'medium' } },
      { ...good, output_config: { effort: 'high' } },
      { ...good, output_config: { effort: 'low', extra: 1 } },
      { ...good, thinking: { type: 'disabled' } },
      { ...good, chat_template_kwargs: { enable_thinking: false } },
      { ...good, tool_choice: { type: 'any' } },
      { ...good, tool_choice: { type: 'tool', name: 'no_action' } },
      { ...good, tool_choice: { type: 'auto' }, tools: [] },
      { ...good, model: 'another' },
      { ...good, stream: true },
    ];
    for (const body of bad) assert.equal(assertSafeBody(body), false, JSON.stringify(Object.keys(body)));
  });

  test('shapes: messages, roles, blocks, tools and system are checked; extra keys refused where the box reads them', () => {
    const refusals = [
      [{ ...input(), messages: [] }, 'messages'],
      [{ ...input(), messages: 'text' }, 'messages'],
      [{ ...input(), messages: [{ role: 'system', content: 'x' }] }, 'message-role'],
      [{ ...input(), messages: [{ role: 'user', content: 'x', chat_template_kwargs: {} }] }, 'message-field:chat_template_kwargs'],
      [{ ...input(), messages: [{ role: 'user', content: [] }] }, 'message-content'],
      [{ ...input(), messages: [{ role: 'user', content: [{ type: 'image' }] }] }, 'content-block'],
      [{ ...input(), tools: [{ name: 'x', description: 'y', input_schema: {}, cache_control: {} }] }, 'tool-field:cache_control'],
      [{ ...input(), tools: [{ name: 'bad name', description: 'y', input_schema: {} }] }, 'tool'],
      [{ ...input(), tools: {} }, 'tools'],
      [{ ...input(), system: 5 }, 'system'],
      [{ ...input(), system: [{ type: 'text', text: 'x', cache_control: {} }] }, 'system-field:cache_control'],
      [{ ...input(), 'odd key!': 1 }, 'field-not-allowed:unknown'],
    ];
    for (const [bad, reason] of refusals) assert.equal(buildRequest(bad).reason, reason, reason);
    assert.equal(buildRequest(null).reason, 'input');
    assert.equal(buildRequest([]).reason, 'input');
    const cyclic = input('loop');
    cyclic.messages[0].content = [{ type: 'text', text: 'x' }];
    cyclic.messages[0].content[0].self = cyclic.messages[0].content[0];
    assert.equal(buildRequest(cyclic).reason, 'not-json');
  });

  test('a body over 240k characters is too large without asking the box', () => {
    const big = input('summary', { messages: [{ role: 'user', content: 'word '.repeat(50_000) }] });
    assert.deepEqual(buildRequest(big), { ok: false, code: 'too-large', reason: 'chars' });
  });

  test('countBody: the same prompt, no settings', () => {
    const { body } = buildRequest(input('loop-fallback'));
    assert.deepEqual(Object.keys(countBody(body)), ['model', 'tools', 'system', 'messages']);
  });
});

describe('the addresses and the key', () => {
  const LAN = 'OTTIS_BOX_LAN_URL';

  test('http(s) origins only: no credentials, path, query or fragment; the error names the variable, never the value', () => {
    const bad = [
      'ftp://fakebox:21/',
      'fakebox:8080',
      'http://user:pass@fakebox:8080/',
      'http://user@fakebox:8080/',
      'http://fakebox:8080/v1',
      'http://fakebox:8080/?x=1',
      'http://fakebox:8080/?',
      'http://fakebox:8080/#frag',
      'http://fake box:8080/',
      'file:///fake/box',
      'data:text/plain,fake',
      'not a url',
    ];
    for (const value of bad) {
      assert.throws(
        () => parseBoxUrl(value, LAN, 'lan'),
        (err) => err instanceof BoxConfigError && err.message.startsWith(LAN) && !err.message.includes('fakebox') && !err.message.includes('pass'),
        value,
      );
    }
    assert.deepEqual({ ...parseBoxUrl('http://127.0.0.1:8080', LAN, 'lan') }, { label: 'lan', protocol: 'http:', hostname: '127.0.0.1', port: 8080 });
    assert.deepEqual({ ...parseBoxUrl('https://fakebox.example/', LAN, 'tailscale') }, { label: 'tailscale', protocol: 'https:', hostname: 'fakebox.example', port: 443 });
    assert.equal(parseBoxUrl('http://[::1]:8080/', LAN, 'lan').hostname, '::1');
  });

  test('readBoxConfig: LAN first, then Tailscale; at least one; the key file from OTTIS_BOX_KEY_FILE or the compose secret', () => {
    const both = readBoxConfig({ OTTIS_BOX_LAN_URL: 'http://127.0.0.1:1/', OTTIS_BOX_TAILSCALE_URL: 'http://127.0.0.1:2/', OTTIS_BOX_KEY_FILE: '/fake/key' });
    assert.deepEqual(both.addresses.map((a) => [a.label, a.port]), [['lan', 1], ['tailscale', 2]]);
    assert.equal(both.keyFile, '/fake/key');
    const tsOnly = readBoxConfig({ OTTIS_BOX_LAN_URL: '  ', OTTIS_BOX_TAILSCALE_URL: 'http://127.0.0.1:2/' });
    assert.deepEqual(tsOnly.addresses.map((a) => a.label), ['tailscale']);
    assert.equal(tsOnly.keyFile, DOCKER_KEY_FILE);
    assert.throws(() => readBoxConfig({}), BoxConfigError);
    assert.throws(() => readBoxConfig({ OTTIS_BOX_LAN_URL: '', OTTIS_BOX_TAILSCALE_URL: '' }), BoxConfigError);
    assert.throws(() => readBoxConfig({ OTTIS_BOX_LAN_URL: 'http://127.0.0.1:1/', OTTIS_BOX_TAILSCALE_URL: 'http://127.0.0.1:2/path' }), /OTTIS_BOX_TAILSCALE_URL/);
  });

  test('plain http only to loopback or Tailscale; https anywhere; the error names the variables, never the URL', () => {
    const plainOk = [
      'http://127.0.0.1:8080/',
      'http://127.5.6.7:8080/',
      'http://localhost:8080/',
      'http://[::1]:8080/',
      'http://100.64.0.1:8080/',
      'http://100.127.255.254:8080/',
      'http://[fd7a:115c:a1e0::1]:8080/',
      'http://[fd7a:115c:a1e0:ab12::5]:8080/',
      'http://fakebox.tailfake.ts.net:8080/',
    ];
    for (const value of plainOk) assert.equal(parseBoxUrl(value, LAN, 'lan').protocol, 'http:', value);
    const plainRefused = [
      'http://fakebox.lan:8080/',
      'http://192.168.1.20:8080/',
      'http://10.0.0.5:8080/',
      'http://100.63.255.255:8080/',
      'http://100.128.0.1:8080/',
      'http://[fd7a:115c:a1e1::1]:8080/',
      'http://[fe80::1]:8080/',
      'http://[::ffff:127.0.0.1]:8080/',
      'http://ts.net.fakeevil.example:8080/',
      'http://fakets.net:8080/',
    ];
    for (const value of plainRefused) {
      assert.throws(
        () => parseBoxUrl(value, LAN, 'lan'),
        (err) => err instanceof BoxConfigError && err.message.startsWith(`${LAN} must use https`) && err.message.includes('OTTIS_BOX_ALLOW_PLAIN_HTTP=1') && !err.message.includes('fake') && !err.message.includes('168'),
        value,
      );
      assert.equal(parseBoxUrl(value, LAN, 'lan', true).protocol, 'http:', `${value} with the opt-in`);
      assert.equal(parseBoxUrl(value.replace('http:', 'https:'), LAN, 'lan').protocol, 'https:', `${value} over https`);
    }
  });

  test('OTTIS_BOX_ALLOW_PLAIN_HTTP: 1 allows plain http on the LAN; empty or 0 does not; anything else is refused', () => {
    const lan = { OTTIS_BOX_LAN_URL: 'http://fakebox.lan:8080/' };
    assert.equal(readBoxConfig({ ...lan, OTTIS_BOX_ALLOW_PLAIN_HTTP: '1' }).addresses[0].protocol, 'http:');
    for (const off of [undefined, '', '0']) assert.throws(() => readBoxConfig({ ...lan, OTTIS_BOX_ALLOW_PLAIN_HTTP: off }), /must use https/);
    for (const odd of ['yes', 'true', '2']) {
      assert.throws(() => readBoxConfig({ ...lan, OTTIS_BOX_ALLOW_PLAIN_HTTP: odd }), (e) => e instanceof BoxConfigError && e.message === 'OTTIS_BOX_ALLOW_PLAIN_HTTP must be 1, 0 or empty');
    }
  });

  test('readKey: a regular file of at most 4 KiB, one header value; otherwise a fixed reason, never the path', async (t) => {
    const k = keyFile();
    t.after(k.remove);
    assert.deepEqual(await readKey(k.file), { ok: true, key: FAKE_KEY });
    k.write('fake key with spaces');
    assert.deepEqual(await readKey(k.file), { ok: false, reason: 'key-malformed' });
    k.write('');
    assert.deepEqual(await readKey(k.file), { ok: false, reason: 'key-malformed' });
    k.write('fake\u0000key');
    assert.deepEqual(await readKey(k.file), { ok: false, reason: 'key-malformed' });
    k.write('k'.repeat(5000));
    assert.deepEqual(await readKey(k.file), { ok: false, reason: 'key-too-big' });
    assert.deepEqual(await readKey(`${k.file}.missing`), { ok: false, reason: 'key-missing' });
    // A directory (a FIFO or a device would be refused the same way, by fstat, on Linux).
    const dir = await readKey(dirname(k.file));
    assert.equal(dir.ok, false);
    assert.ok(['key-not-file', 'key-unreadable'].includes(dir.reason), dir.reason);
  });
});

describe('the factories', () => {
  const fake = { boxState: { findOne() {}, findOneAndUpdate() {}, updateOne() {} }, raiseAlert() {}, holder: 'tools' };

  test('createBoxClient takes production options only: no env, lookup, clock, timers or timeouts', () => {
    for (const hook of ['env', 'lookup', 'now', 'sleep', 'setInterval', 'clearInterval', 'timeoutsMs']) {
      assert.throws(() => box.createBoxClient({ ...fake, [hook]: {} }), (e) => e instanceof TypeError && e.message.includes('testing.js'), hook);
    }
  });

  test('createBoxClient reads the addresses from process.env', (t) => {
    const saved = { ...process.env };
    t.after(() => {
      for (const k of ['OTTIS_BOX_LAN_URL', 'OTTIS_BOX_TAILSCALE_URL', 'OTTIS_BOX_ALLOW_PLAIN_HTTP']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });
    delete process.env.OTTIS_BOX_LAN_URL;
    delete process.env.OTTIS_BOX_TAILSCALE_URL;
    assert.throws(() => box.createBoxClient(fake), box.BoxConfigError);
    process.env.OTTIS_BOX_LAN_URL = 'http://127.0.0.1:9/';
    assert.equal(typeof box.createBoxClient(fake).call, 'function');
    process.env.OTTIS_BOX_LAN_URL = 'http://fakebox.lan:9/';
    delete process.env.OTTIS_BOX_ALLOW_PLAIN_HTTP;
    assert.throws(() => box.createBoxClient(fake), /must use https/);
  });

  test('the test factory refuses to run under NODE_ENV=production', (t) => {
    const saved = process.env.NODE_ENV;
    t.after(() => {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    });
    process.env.NODE_ENV = 'production';
    assert.throws(() => createBoxClientForTests({ ...fake, env: { OTTIS_BOX_LAN_URL: 'http://127.0.0.1:9/' } }), /tests only/);
  });

  test('the package exports only index.js: the test factory is not reachable by the package name', async () => {
    await assert.rejects(import('ottis/harness/box/testing.js'), (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    await assert.rejects(import('ottis/harness/box/client.js'), (e) => e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED');
    assert.equal(typeof (await import('ottis/harness/box')).createBoxClient, 'function');
  });
});
