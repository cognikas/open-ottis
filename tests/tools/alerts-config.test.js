// The tools' alerts agree with the panel's ALERT_TYPES (unknown types dropped), levels included; and the
// tools' configuration: binding, port, Mongo URL, secrets read when needed.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ALERT_TYPES } from '../../panel/lib/server/alerts.ts';
import { alertIds, alertRaiser, ALERTS_COLLECTION, TOOLS_ALERT_TYPES } from '../../tools/alerts.ts';
import { ConfigError, loadToolsConfig, mongoPassword } from '../../tools/config.ts';
import { fakeDb } from './helpers.js';

describe('alerts', () => {
  test('every 5.8 type and token.loop-expiring, at its level', () => {
    assert.deepEqual(TOOLS_ALERT_TYPES, {
      'tools.approval-waiting': 'info',
      'box.resumed': 'info',
      'tools.send-unknown': 'warning',
      'tools.no-event': 'warning',
      'tools.token-denied-burst': 'warning',
      'tools.hold-expired': 'warning',
      'tools.reminder-lost': 'warning',
      'tools.lease-expired': 'warning',
      'token.loop-expiring': 'warning',
      'tools.policy-unavailable': 'critical',
      'tools.audit-failed': 'critical',
      'box.paused': 'critical',
    });
  });

  test("the panel knows every one, at the same level (else it would drop them)", () => {
    for (const [type, level] of Object.entries(TOOLS_ALERT_TYPES)) assert.equal(ALERT_TYPES[type], level, type);
  });

  test('stored in ottismanager_alerts as {at, type, severity, ids}, ids allowlisted and id-shaped', async () => {
    const f = fakeDb();
    const at = new Date('2026-12-09T15:00:00Z');
    await alertRaiser(() => f.db, () => at)('tools.token-denied-burst', { count: 10, text: 'Fake words', tokenId: 'fake token with spaces', sessionId: 'session:fake-builder' });
    assert.equal(ALERTS_COLLECTION, 'ottismanager_alerts');
    const [doc] = f.docs('ottismanager_alerts');
    assert.deepEqual({ ...doc, _id: undefined }, { _id: undefined, at, type: 'tools.token-denied-burst', severity: 'warning', ids: { count: 10, sessionId: 'session:fake-builder' } });
    assert.deepEqual(alertIds({ count: Infinity, code: 'load', kind: 'loop' }), { code: 'load', kind: 'loop' });
  });

  test('a failed insert is reported by type only and never thrown', async () => {
    const f = fakeDb();
    f.state.down = true;
    const lines = [];
    const err = console.error;
    console.error = (l) => lines.push(l);
    try {
      await alertRaiser(() => f.db)('box.paused', { code: 'x' });
    } finally {
      console.error = err;
    }
    assert.deepEqual(lines, ['ottis-tools: alert box.paused not recorded (MongoNetworkError)']);
  });
});

describe('configuration', () => {
  const sources = ({ env = {}, secrets = {}, dotenv = null } = {}) => {
    const reads = [];
    return {
      reads,
      env,
      secret: (name) => (reads.push(name), secrets[name] ?? null),
      dotenv: (keys) => (dotenv ? Object.fromEntries(keys.map((k) => [k, dotenv[k]])) : null),
    };
  };
  const URL_ENV = { OTTIS_TOOLS_PORT: '4785', OTTIS_TOOLS_MONGO_URL: 'mongodb://mongo:27017/?directConnection=true' };

  test('defaults: 127.0.0.1, the ottis database, the two host names', () => {
    const cfg = loadToolsConfig(sources({ env: URL_ENV }));
    assert.equal(cfg.listen, '127.0.0.1');
    assert.equal(cfg.port, 4785);
    assert.deepEqual([...cfg.hosts], ['ottis-tools.localhost:4785', 'ottis-tools:4785']);
    assert.deepEqual(cfg.mongo, { url: 'mongodb://mongo:27017/?directConnection=true', dbName: 'ottis', username: 'ottis_tools' });
    assert.ok(Object.isFrozen(cfg));
    assert.ok(!('password' in cfg.mongo), 'no secret in the config object');
  });

  test('binding: loopback for a host run; 0.0.0.0 only through OTTIS_TOOLS_LISTEN (the image)', () => {
    assert.equal(loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_BIND: '::1' } })).listen, '::1');
    for (const bind of ['0.0.0.0', '10.1.2.3', '100.64.0.1', '::']) assert.throws(() => loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_BIND: bind } })), ConfigError, bind);
    assert.equal(loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_LISTEN: '0.0.0.0', OTTIS_TOOLS_BIND: '100.64.0.1' } })).listen, '0.0.0.0');
    assert.throws(() => loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_LISTEN: '10.1.2.3' } })), ConfigError);
  });

  test('the port is required; the Mongo URL carries no credentials; the database is ottis or ottis_test', () => {
    assert.throws(() => loadToolsConfig(sources({ env: { OTTIS_TOOLS_MONGO_URL: URL_ENV.OTTIS_TOOLS_MONGO_URL } })), /OTTIS_TOOLS_PORT/);
    for (const port of ['80', '70000', 'abc', '']) assert.throws(() => loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_PORT: port } })), ConfigError, port);
    assert.throws(() => loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_MONGO_URL: 'mongodb://user:fake@mongo:27017/' } })), /without credentials/);
    assert.throws(() => loadToolsConfig(sources({ env: { OTTIS_TOOLS_PORT: '4785' } })), /OTTIS_TOOLS_MONGO_URL/);
    assert.equal(loadToolsConfig(sources({ env: { OTTIS_TOOLS_PORT: '4785' }, dotenv: { OTTIS_BIND: '127.0.0.1', OTTIS_MONGO_PORT: '4781' } })).mongo.url, 'mongodb://127.0.0.1:4781/?directConnection=true');
    assert.throws(() => loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_DB: 'admin' } })), ConfigError);
    assert.equal(loadToolsConfig(sources({ env: { ...URL_ENV, OTTIS_TOOLS_DB: 'ottis_test' } })).mongo.dbName, 'ottis_test');
  });

  test('the Mongo password is read from the secret file each time it is needed, at least 16 characters, never echoed', () => {
    const fakePassword = 'fake-password-of-length';
    const src = sources({ secrets: { mongo_tools_password: fakePassword } });
    assert.equal(mongoPassword(src), fakePassword);
    assert.equal(mongoPassword(src), fakePassword);
    assert.deepEqual(src.reads, ['mongo_tools_password', 'mongo_tools_password']);
    const short = sources({ secrets: { mongo_tools_password: 'short-fake' } });
    assert.throws(() => mongoPassword(short), (e) => e instanceof ConfigError && !e.message.includes('short-fake'));
    assert.throws(() => mongoPassword(sources()), ConfigError);
    assert.equal(mongoPassword(sources({ dotenv: { OTTIS_MONGO_TOOLS_PASSWORD: fakePassword } })), fakePassword, '.env outside Docker');
  });
});
