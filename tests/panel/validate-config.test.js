// Panel: input validation before anything reaches Mongo (A05), and configuration that refuses to start when something is missing or weak (A02). Fake values only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { isValid, parse, formToObject, MAX_TESTER_TEXT } from '../../panel/lib/server/validate.ts';
import { ConfigError, base64Bytes, loadConfig } from '../../panel/lib/server/config.ts';

describe('validation', () => {
  test('engine questions: typed facts only, text capped', () => {
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'person:fake-owner', chat: 'chat:fake-family', text: 'hi' }), true);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'special:unknown', text: 'x'.repeat(MAX_TESTER_TEXT) }), true);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'special:unknown', text: 'x'.repeat(MAX_TESTER_TEXT + 1) }), false);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: { $ne: null } }), false);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'person:x', chat: { $gt: '' } }), false);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'person:x', extra: 1 }), false);
    assert.equal(isValid('engineAsk', { action: 'drop-tables', actor: 'person:x' }), false);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'person:X Y' }), false);
    assert.equal(isValid('engineAsk', { action: 'wake', actor: 'person:x', paused: 'true' }), false);
  });

  test('tokens: named scopes only, lifetime capped, purpose plain', () => {
    const ok = { kind: 'personal', purpose: 'Read the policy', scopes: ['policy:read'], expiresInDays: 30 };
    assert.equal(isValid('tokenCreate', ok), true);
    assert.equal(isValid('tokenCreate', { ...ok, scopes: ['policy:*'] }), false);
    assert.equal(isValid('tokenCreate', { ...ok, scopes: ['*'] }), false);
    assert.equal(isValid('tokenCreate', { ...ok, scopes: [] }), false);
    assert.equal(isValid('tokenCreate', { ...ok, expiresInDays: 91 }), false);
    assert.equal(isValid('tokenCreate', { ...ok, purpose: '<script>' }), false);
    assert.equal(isValid('tokenCreate', { ...ok, kind: 'admin' }), false);
    assert.equal(isValid('tokenId', { tokenId: 'a'.repeat(24) }), true);
    assert.equal(isValid('tokenId', { tokenId: { $ne: '' } }), false);
    assert.equal(isValid('killSwitch', { confirm: 'REVOKE ALL AGENT TOKENS' }), true);
    assert.equal(isValid('killSwitch', { confirm: 'yes' }), false);
  });

  test('users: 14 characters minimum, no composition rules', () => {
    const u = { name: 'Fake Admin', email: 'admin@example.test', role: 'admin', password: 'correct horse battery' };
    assert.equal(isValid('userCreate', u), true);
    assert.equal(isValid('userCreate', { ...u, password: 'alllowercaseletters' }), true);
    assert.equal(isValid('userCreate', { ...u, password: 'Short1!' }), false);
    assert.equal(isValid('userCreate', { ...u, role: 'root' }), false);
    assert.equal(isValid('userRole', { userId: 'b'.repeat(24), role: 'superadmin' }), true);
  });

  test('codes, reveals and WebSocket messages', () => {
    assert.equal(isValid('stepUp', { code: '123456' }), true);
    for (const code of ['12345', '1234567', 'abcdef', 123456]) assert.equal(isValid('stepUp', { code }), false);
    assert.equal(isValid('reveal', { id: 'person:fake-owner', field: 'phones', index: 0 }), true);
    assert.equal(isValid('reveal', { id: 'person:fake-owner', field: 'name', index: 0 }), false);
    assert.equal(isValid('reveal', { id: 'person:fake-owner', field: 'phones', index: -1 }), false);
    assert.equal(isValid('wsAuth', { type: 'auth', token: 'ottis_x' }), true);
    assert.equal(isValid('wsAuth', { type: 'auth', token: 'x'.repeat(201) }), false);
    assert.equal(isValid('wsPing', { type: 'ping', extra: 1 }), false);
  });

  test('parse throws InvalidInput without echoing the value', () => {
    assert.throws(() => parse('stepUp', { code: 'SECRET-VALUE' }), (e) => e.name === 'InvalidInput' && !e.message.includes('SECRET-VALUE'));
  });

  test('formToObject: checkboxes, integers, repeated keys, no action ids', () => {
    const f = new FormData();
    f.append('$ACTION_ID_abc', '');
    f.append('kind', 'personal');
    f.append('scopes', 'policy:read');
    f.append('scopes', 'engine:ask');
    f.append('expiresInDays', '30');
    f.append('paused', 'on');
    const o = formToObject(f, { booleans: ['paused', 'online'], integers: ['expiresInDays'], arrays: ['scopes'] });
    assert.deepEqual(o, { paused: true, online: false, scopes: ['policy:read', 'engine:ask'], kind: 'personal', expiresInDays: 30 });
  });
});

describe('configuration', () => {
  const secret = randomBytes(64).toString('base64');
  const sources = (over = {}) => ({
    env: { NODE_ENV: 'production', OTTIS_PANEL_PORT: '4784', OTTIS_PANEL_MONGO_URL: 'mongodb://mongo:27017/?directConnection=true', ...over.env },
    secret: (name) => ({ mongo_panel_password: 'p'.repeat(32), panel_auth_secret: secret, ...over.secrets })[name] ?? null,
    dotenv: () => over.dotenv ?? null,
  });

  test('a complete configuration loads', () => {
    const c = loadConfig(sources());
    assert.equal(c.port, 4784);
    assert.deepEqual([...c.hosts], ['ottis-panel.localhost:4784']);
    assert.deepEqual([...c.origins], ['http://ottis-panel.localhost:4784']);
    assert.equal(c.baseURL, 'http://ottis-panel.localhost:4784');
    assert.equal(c.mongo.username, 'ottis_panel');
    assert.equal(c.mongo.dbName, 'ottis');
    assert.equal(c.dev, false);
  });

  test('the auth secret must decode to at least 64 bytes', () => {
    assert.equal(base64Bytes(secret), 64);
    assert.throws(() => loadConfig(sources({ secrets: { panel_auth_secret: randomBytes(63).toString('base64') } })), ConfigError);
    assert.throws(() => loadConfig(sources({ secrets: { panel_auth_secret: '$'.repeat(100) } })), ConfigError);
    assert.throws(() => loadConfig(sources({ secrets: { panel_auth_secret: 'x'.repeat(84) } })), ConfigError);
    assert.throws(() => loadConfig(sources({ secrets: { panel_auth_secret: undefined } })), ConfigError);
  });

  test('missing or weak values stop the start', () => {
    assert.throws(() => loadConfig(sources({ env: { OTTIS_PANEL_PORT: undefined } })), ConfigError);
    assert.throws(() => loadConfig(sources({ env: { OTTIS_PANEL_PORT: '80' } })), ConfigError);
    assert.throws(() => loadConfig(sources({ secrets: { mongo_panel_password: 'short' } })), ConfigError);
    assert.throws(() => loadConfig(sources({ env: { OTTIS_PANEL_MONGO_URL: 'mongodb://user:pw@mongo:27017/' } })), ConfigError);
    assert.throws(() => loadConfig(sources({ env: { OTTIS_PANEL_MONGO_URL: undefined } })), ConfigError);
    assert.throws(() => loadConfig(sources({ env: { OTTIS_PANEL_DB: 'admin' } })), ConfigError);
    assert.throws(() => loadConfig(sources({ env: { BETTER_AUTH_TELEMETRY: '1' } })), ConfigError);
  });

  test('error messages never carry the values', () => {
    try {
      loadConfig(sources({ secrets: { mongo_panel_password: 'tiny-secret' } }));
      assert.fail('should throw');
    } catch (e) {
      assert.ok(!e.message.includes('tiny-secret'));
    }
  });

  test('outside Docker, the .env keys fill in (secret files win when both exist)', () => {
    const c = loadConfig({
      env: { NODE_ENV: 'development' },
      secret: () => null,
      dotenv: () => ({ OTTIS_PANEL_PORT: '4784', OTTIS_BIND: '127.0.0.1', OTTIS_MONGO_PORT: '27017', OTTIS_MONGO_PANEL_PASSWORD: 'q'.repeat(32), OTTIS_PANEL_AUTH_SECRET: secret }),
    });
    assert.equal(c.mongo.url, 'mongodb://127.0.0.1:27017/?directConnection=true');
    assert.equal(c.dev, true);
    const both = loadConfig({ ...sources(), dotenv: () => ({ OTTIS_MONGO_PANEL_PASSWORD: 'q'.repeat(32) }) });
    assert.equal(both.mongo.password, 'p'.repeat(32));
  });
});
