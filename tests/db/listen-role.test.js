// The listener's Mongo user (docs/phase-3.md §5, §6), offline: infra/mongo/init.js gives ottis_listen the role ottisListen on
// ottis and ottis_test: insert on events, find on the 8 policy collections and on migration 0009's two views, nothing else
// (not the actions or events under the views). The user is optional (an empty secret skips it, a blank one strips roles,
// a shared password is refused). Fake secrets only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COLLECTIONS } from '../../db/collections.js';
import { FAKE_SECRET, privilegesOf, runInit, TOOLS_LIST } from '../infra/run-init.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const SECRET = '/run/secrets/mongo_listen_password';
const POLICY = Object.keys(COLLECTIONS);
const isListenUser = (c) => c.createUser === 'ottis_listen' || c.updateUser === 'ottis_listen';

describe('ottisListen and ottis_listen (mongo-init)', () => {
  test('on ottis and ottis_test: insert on events, find on the policy and the two views, nothing else', () => {
    const commands = runInit();
    const role = commands.find((c) => c.createRole === 'ottisListen');
    assert.ok(role, 'init.js creates the ottisListen role');
    assert.deepEqual(commands.find((c) => c.createUser === 'ottis_listen').roles, [{ role: 'ottisListen', db: 'admin' }]);
    // No inherited roles: the privileges below are all it has.
    assert.deepEqual(role.roles, []);
    const privs = privilegesOf(role);
    assert.deepEqual([...privs.keys()], ['ottis', 'ottis_test']);
    assert.ok(!role.privileges.some((p) => p.resource.db === '' || p.resource.collection === ''), 'nothing on a whole database');
    assert.equal(POLICY.length, 8);
    const expected = {
      [TOOLS_LIST.shared.events]: ['insert'],
      ...Object.fromEntries(POLICY.map((c) => [c, ['find']])),
      [TOOLS_LIST.views.listenSentActions]: ['find'],
      [TOOLS_LIST.views.listenEvents]: ['find'],
    };
    for (const db of ['ottis', 'ottis_test']) {
      assert.deepEqual(Object.fromEntries(privs.get(db)), expected, db);
      // the collections under the views, the Stop switch, the questions: never
      for (const c of [TOOLS_LIST.tools.actions, TOOLS_LIST.tools.state, TOOLS_LIST.tools.questions, TOOLS_LIST.views.loopNames]) assert.ok(!privs.get(db).has(c), `${db}.${c}`);
    }
  });

  for (const [label, content] of [
    ['missing', null],
    ['empty', ''],
    ['too short', 'short'],
  ]) {
    test(`without a usable secret (${label}): skipped with a log line; an existing user loses its roles; the rest still made`, () => {
      const out = [];
      const commands = runInit({ [SECRET]: content }, out);
      assert.ok(!commands.some(isListenUser));
      assert.ok(out.some((l) => l.startsWith('user ottis_listen: skipped (') && l.includes('the listener cannot work')), out.join(' | '));
      for (const u of ['ottis', 'ottis_migrate', 'ottis_panel', 'ottis_tools', 'ottis_loop', 'ottis_inject']) assert.ok(commands.some((c) => c.createUser === u), u);
      assert.ok(commands.some((c) => c.createRole === 'ottisListen'));
      assert.equal(out.at(-1), 'mongo-init done');
      const again = runInit({ [SECRET]: content }, [], { existingUsers: ['ottis_listen'] });
      assert.deepEqual(again.filter(isListenUser), [{ updateUser: 'ottis_listen', roles: [] }]);
      assert.ok(!out.join('\n').includes(FAKE_SECRET));
    });
  }

  test('an existing user with a usable password gets its password and role back', () => {
    const sent = runInit({}, [], { existingUsers: ['ottis_listen'] }).filter(isListenUser);
    assert.equal(sent.length, 1);
    assert.ok(typeof sent[0].pwd === 'string' && sent[0].pwd.length >= 16);
    assert.deepEqual(sent[0].roles, [{ role: 'ottisListen', db: 'admin' }]);
  });

  const SHARED = 'fake-shared-password-abcdefghij';
  for (const [label, other] of [
    ['the inject one', 'mongo_inject_password'],
    ['the app one', 'mongo_app_password'],
  ]) {
    test(`a password shared with another user is refused: ${label}`, () => {
      const out = [];
      const commands = runInit({ [SECRET]: SHARED, [`/run/secrets/${other}`]: SHARED }, out, { existingUsers: ['ottis_listen'] });
      assert.deepEqual(commands.filter(isListenUser), [{ updateUser: 'ottis_listen', roles: [] }]);
      assert.match(out.find((l) => l.startsWith('user ottis_listen: skipped (')), /is the same password as .*; each user needs its own/);
      assert.equal(out.at(-1), 'mongo-init done');
      assert.ok(!out.join('\n').includes(SHARED));
    });
  }
});

describe('compose and the env template', () => {
  const compose = read('../../docker-compose.yml');

  test('mongo-init gets the listen secret from OTTIS_MONGO_LISTEN_PASSWORD; no other service does', () => {
    const start = compose.indexOf('\n  mongo-init:\n');
    const end = start + 1 + compose.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    assert.match(compose.slice(start, end), /\n {6}- mongo_listen_password\n/);
    assert.match(compose, /\n {2}mongo_listen_password:\n {4}environment: OTTIS_MONGO_LISTEN_PASSWORD\n/);
    assert.equal(compose.split('- mongo_listen_password').length, 2, 'mongo-init only');
  });

  test('.env.example names the variable, empty', () => {
    assert.match(read('../../.env.example'), /^OTTIS_MONGO_LISTEN_PASSWORD=$/m);
  });
});
