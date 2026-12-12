// The test injector's Mongo user (docs/phase-2b.md §4.1), offline: infra/mongo/init.js gives ottis_inject the role ottisInject on ottis_test only;
// the user is optional (an empty secret skips it, a blank one strips roles, a shared password is refused). Live side: tests/db/events.test.js. Fake secrets only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COLLECTIONS } from '../../db/collections.js';
import { FAKE_SECRET, privilegesOf, runInit } from '../infra/run-init.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SECRET = '/run/secrets/mongo_inject_password';
const POLICY = Object.keys(COLLECTIONS).sort();

describe('ottisInject and ottis_inject (mongo-init)', () => {
  test('ottis_test only: insert on events, find on the 8 policy collections, nothing else', () => {
    const commands = runInit();
    const role = commands.find((c) => c.createRole === 'ottisInject');
    assert.ok(role, 'init.js creates the ottisInject role');
    assert.deepEqual(commands.find((c) => c.createUser === 'ottis_inject').roles, [{ role: 'ottisInject', db: 'admin' }]);
    const privs = privilegesOf(role);
    assert.deepEqual([...privs.keys()], ['ottis_test'], 'never the live database');
    assert.equal(POLICY.length, 8);
    assert.deepEqual(Object.fromEntries(privs.get('ottis_test')), { events: ['insert'], ...Object.fromEntries(POLICY.map((c) => [c, ['find']])) });
    // No inherited roles: the privileges above are all it has.
    assert.deepEqual(role.roles, []);
  });

  for (const [label, content] of [
    ['missing', null],
    ['empty', ''],
    ['too short', 'short'],
  ]) {
    test(`without a usable secret (${label}): skipped with a log line; an existing user loses its roles; the rest still made`, () => {
      const out = [];
      const commands = runInit({ [SECRET]: content }, out);
      assert.ok(!commands.some((c) => c.createUser === 'ottis_inject' || c.updateUser === 'ottis_inject'));
      assert.ok(out.some((l) => l.startsWith('user ottis_inject: skipped (') && l.includes('nothing can inject test events')), out.join(' | '));
      for (const u of ['ottis', 'ottis_migrate', 'ottis_panel', 'ottis_tools', 'ottis_loop']) assert.ok(commands.some((c) => c.createUser === u), u);
      assert.ok(commands.some((c) => c.createRole === 'ottisInject'));
      assert.equal(out.at(-1), 'mongo-init done');
      const again = runInit({ [SECRET]: content }, [], { existingUsers: ['ottis_inject'] });
      assert.deepEqual(again.filter((c) => c.createUser === 'ottis_inject' || c.updateUser === 'ottis_inject'), [{ updateUser: 'ottis_inject', roles: [] }]);
      assert.ok(!out.join('\n').includes(FAKE_SECRET));
    });
  }

  test("an existing user with a usable password gets its password and role back", () => {
    const sent = runInit({}, [], { existingUsers: ['ottis_inject'] }).filter((c) => c.createUser === 'ottis_inject' || c.updateUser === 'ottis_inject');
    assert.equal(sent.length, 1);
    assert.ok(typeof sent[0].pwd === 'string' && sent[0].pwd.length >= 16);
    assert.deepEqual(sent[0].roles, [{ role: 'ottisInject', db: 'admin' }]);
  });

  const SHARED = 'fake-shared-password-abcdefghij';
  for (const [label, other, user] of [
    ['the tools one', 'mongo_tools_password', 'ottis_tools'],
    ['the migrate one', 'mongo_migrate_password', null],
  ]) {
    test(`a password shared with another user is refused: ${label}`, () => {
      const out = [];
      const commands = runInit({ [SECRET]: SHARED, [`/run/secrets/${other}`]: SHARED }, out, { existingUsers: ['ottis_inject'] });
      assert.deepEqual(commands.filter((c) => c.createUser === 'ottis_inject' || c.updateUser === 'ottis_inject'), [{ updateUser: 'ottis_inject', roles: [] }]);
      assert.match(out.find((l) => l.startsWith('user ottis_inject: skipped (')), /is the same password as .*; each user needs its own/);
      if (user) assert.ok(out.some((l) => l.startsWith(`user ${user}: skipped (`)), user);
      assert.equal(out.at(-1), 'mongo-init done');
      assert.ok(!out.join('\n').includes(SHARED));
    });
  }
});

describe('compose, the env template and the script', () => {
  const compose = read('../../docker-compose.yml');

  test('mongo-init gets the inject secret from OTTIS_MONGO_INJECT_PASSWORD; no other service does', () => {
    const start = compose.indexOf('\n  mongo-init:\n');
    const end = start + 1 + compose.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    assert.match(compose.slice(start, end), /\n {6}- mongo_inject_password\n/);
    assert.match(compose, /\n {2}mongo_inject_password:\n {4}environment: OTTIS_MONGO_INJECT_PASSWORD\n/);
    assert.equal(compose.split('- mongo_inject_password').length, 2, 'mongo-init only');
  });

  test('.env.example names the variable, empty', () => {
    assert.match(read('../../.env.example'), /^OTTIS_MONGO_INJECT_PASSWORD=$/m);
  });

  test('the injector connects as ottis_inject, to ottis_test only, and the service has no injecting endpoint', () => {
    const script = read('../../scripts/inject-event.mjs');
    assert.match(script, /username: 'ottis_inject'/);
    // One database, named once: no flag can point it anywhere else.
    assert.match(script, /export const INJECT_DB = TEST_DB;/);
    assert.match(script, /mongodb:\/\/\$\{env\.OTTIS_BIND\}:\$\{env\.OTTIS_MONGO_PORT\}\/\$\{INJECT_DB\}\?/);
    assert.doesNotMatch(script, /--db/);
    for (const f of ['../../tools/server.ts', '../../tools/app.ts', '../../tools/events/routes.ts', '../../tools/events/index.ts']) {
      assert.doesNotMatch(read(f).replace(/^\s*\/\/.*$/gm, ''), /inject/i, f);
    }
  });
});
