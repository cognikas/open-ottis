// Phase 2B (docs/phase-2b.md §14), offline: one list of the tools service's collections (db/tools-collections.json); migration 0007, the Mongo roles
// ottisTools and ottisLoop and the compose file must match it exactly. Against a real Mongo: tests/db/tools-db.test.js.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import tools from '../../db/migrations/0007-tools-collections.js';
import readViews from '../../db/migrations/0009-read-views.js';
import { COLLECTIONS as POLICY, POLICY_APPLIED, POLICY_META } from '../../db/collections.js';
import { FAKE_SECRET, PANEL_LIST, TOOLS_LIST, privilegesOf, runInit } from '../infra/run-init.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const DAY = 24 * 60 * 60;
const SHARED = Object.values(TOOLS_LIST.shared);
const OWN = Object.values(TOOLS_LIST.tools);
const ALL = [...SHARED, ...OWN];
const PANEL_NAMES = [...Object.values(PANEL_LIST.betterAuth), ...Object.values(PANEL_LIST.panel)];
const DBS = ['ottis', 'ottis_test'];
const NEVER = ['remove', 'createIndex', 'dropIndex', 'collMod', 'createCollection', 'dropCollection', 'dropDatabase', 'convertToCapped', 'renameCollectionSameDB', 'bypassDocumentValidation'];

// Section 14's table: the indexes besides _id (key in order, options) and the TTL.
const TABLE = {
  events: { indexes: [[{ dedupeKey: 1 }, { unique: true }], [{ status: 1, at: 1 }], [{ status: 1, 'lease.until': 1 }], [{ chatId: 1, at: 1 }], [{ 'actor.trust': 1, at: 1 }]], ttl: ['expiresAt', 0] },
  ottistools_actions: { indexes: [[{ eventId: 1, toolUseId: 1 }, { unique: true }], [{ status: 1, heldUntil: 1 }], [{ chatId: 1, textHash: 1, at: 1 }], [{ sentKeys: 1 }], [{ checkAt: 1 }, { partialFilterExpression: { checkAt: { $type: 'date' } } }]], ttl: ['at', 30 * DAY] },
  ottistools_questions: { indexes: [[{ status: 1, at: 1 }], [{ sentKeys: 1 }], [{ ref: 1, status: 1 }], [{ sessionId: 1, status: 1 }]], ttl: ['at', 30 * DAY] },
  ottistools_approvals: { indexes: [[{ status: 1, at: 1 }], [{ actionId: 1 }, { unique: true }]], ttl: ['at', 30 * DAY] },
  ottistools_inbox: { indexes: [[{ sessionId: 1, readAt: 1, at: 1 }]], ttl: ['expiresAt', 0] },
  ottistools_pending: { indexes: [[{ status: 1, at: 1 }], [{ chatId: 1, status: 1 }], [{ chatId: 1, personId: 1, summaryKey: 1 }, { unique: true, partialFilterExpression: { status: 'open', summaryKey: { $exists: true } } }]], ttl: ['expiresAt', 0] },
  ottistools_reminders: { indexes: [[{ chatId: 1, topic: 1 }, { unique: true, partialFilterExpression: { status: 'scheduled' } }], [{ status: 1, dueAt: 1 }]], ttl: ['expiresAt', 0] },
  ottistools_media: { indexes: [[{ chatId: 1, messageKey: 1 }, { unique: true }]], ttl: ['at', 14 * DAY] },
  // The table's {at} index is the TTL index itself (Mongo keeps one index per key).
  ottistools_talk: { indexes: [], ttl: ['at', 30 * DAY] },
  ottistools_audit: { indexes: [[{ eventId: 1, at: 1 }], [{ tool: 1, at: 1 }], [{ 'caller.tokenId': 1, at: 1 }]], ttl: ['at', 180 * DAY] },
  ottistools_state: { indexes: [], ttl: null },
  box_state: { indexes: [], ttl: null },
  ottistools_ratelimit: { indexes: [], ttl: ['at', 2 * DAY] },
  ottismanager_presence: { indexes: [], ttl: ['at', DAY] },
};

const keyOf = (key) => JSON.stringify(Object.entries(key));
const optionsOf = ({ unique, partialFilterExpression }) => ({ unique: unique === true, partial: partialFilterExpression ?? null });

describe('tools collections: one list (db/tools-collections.json)', () => {
  test('names: the shared events and box_state, the tools own ottistools_*, distinct, and none a policy, panel or bookkeeping name', () => {
    assert.deepEqual(TOOLS_LIST.shared, { events: 'events', boxState: 'box_state' });
    for (const n of OWN) assert.match(n, /^ottistools_[a-z_]+$/);
    assert.equal(new Set(ALL).size, ALL.length);
    for (const n of ALL) {
      assert.ok(!(n in POLICY) && n !== POLICY_META && n !== POLICY_APPLIED && n !== 'migrations', n);
      assert.ok(!PANEL_NAMES.includes(n), n);
    }
    assert.equal(TOOLS_LIST.tools.audit, 'ottistools_audit');
    assert.equal(TOOLS_LIST.tools.state, 'ottistools_state');
    assert.equal(PANEL_LIST.panel.presence, 'ottismanager_presence');
  });

  test('views: three plain names, none a collection of any list, the very names migration 0009 makes', () => {
    assert.deepEqual(TOOLS_LIST.views, { listenSentActions: 'listen_sent_actions', listenEvents: 'listen_events', loopNames: 'loop_names' });
    const views = Object.values(TOOLS_LIST.views);
    assert.deepEqual(Object.keys(readViews.views).sort(), [...views].sort());
    for (const n of views) {
      assert.ok(!ALL.includes(n) && !PANEL_NAMES.includes(n) && !(n in POLICY) && n !== POLICY_META && n !== POLICY_APPLIED && n !== 'migrations', n);
    }
    // each over the collection its readers may not read
    assert.deepEqual(Object.fromEntries(Object.entries(readViews.views).map(([n, v]) => [n, v.viewOn])), {
      listen_sent_actions: TOOLS_LIST.tools.actions,
      listen_events: TOOLS_LIST.shared.events,
      loop_names: 'persons',
    });
  });

  test('the root package exports the list, like the panel list', () => {
    const pkg = JSON.parse(read('../../package.json'));
    assert.equal(pkg.exports['./db/tools-collections'], './db/tools-collections.json');
    assert.equal(pkg.exports['./db/tools-collections.json'], './db/tools-collections.json');
  });
});

describe('migration 0007-tools-collections (shape)', () => {
  test('creates exactly the listed collections and the panel presence, each with a validator', () => {
    assert.equal(tools.id, '0007-tools-collections');
    assert.deepEqual([...tools.collections].sort(), [...ALL, PANEL_LIST.panel.presence].sort());
    assert.deepEqual(Object.keys(tools.indexes).sort(), [...tools.collections].sort());
    assert.deepEqual(Object.keys(tools.validators).sort(), [...tools.collections].sort());
    assert.deepEqual(Object.keys(TABLE).sort(), [...tools.collections].sort());
  });

  test("section 14's indexes and TTLs, each with an explicit, distinct name", () => {
    for (const [name, { indexes, ttl }] of Object.entries(TABLE)) {
      const specs = tools.indexes[name];
      const names = specs.map((s) => s.name);
      assert.ok(names.every((n) => typeof n === 'string' && /^[A-Za-z_]+(_[0-9]+d)?$/.test(n)), `${name}: ${names}`);
      assert.equal(new Set(names).size, names.length, name);
      assert.equal(new Set(specs.map((s) => keyOf(s.key))).size, specs.length, `${name}: one index per key`);
      const ttls = specs.filter((s) => s.expireAfterSeconds !== undefined);
      if (ttl) {
        assert.equal(ttls.length, 1, name);
        assert.deepEqual([keyOf(ttls[0].key), ttls[0].expireAfterSeconds], [keyOf({ [ttl[0]]: 1 }), ttl[1]], name);
      } else assert.equal(ttls.length, 0, name);
      const plain = specs.filter((s) => s.expireAfterSeconds === undefined);
      assert.deepEqual(
        plain.map((s) => [keyOf(s.key), optionsOf(s)]).sort(),
        indexes.map(([key, opts = {}]) => [keyOf(key), optionsOf(opts)]).sort(),
        name,
      );
    }
  });

  test('every TTL date is a BSON date the validator requires (a pending item only once closed)', () => {
    for (const [name, { ttl }] of Object.entries(TABLE)) {
      if (!ttl) continue;
      const schema = tools.validators[name];
      assert.deepEqual(schema.properties[ttl[0]], { bsonType: 'date' }, name);
      if (name === 'ottistools_pending') {
        const closed = schema.anyOf.find((b) => b.properties.status.enum[0] === 'closed');
        const open = schema.anyOf.find((b) => b.properties.status.enum[0] === 'open');
        assert.ok(closed.required.includes('expiresAt'));
        assert.deepEqual(open.not, { required: ['expiresAt'] });
      } else assert.ok(schema.required.includes(ttl[0]), name);
    }
  });

  test('the validators pin the spec enums and leave every shape open for later pieces', () => {
    const v = tools.validators;
    assert.deepEqual(v.events.properties.status.enum, ['new', 'queued', 'taken', 'done', 'failed', 'expired', 'handled']);
    assert.deepEqual(v.events.properties.kind.enum, ['wa-message', 'carlos-session', 'session-request', 'reminder', 'schedule']);
    assert.deepEqual(v.events.properties.source.enum, ['listener', 'injector', 'panel', 'tools']);
    assert.deepEqual(v.events.properties.outcome.properties.kind.enum, ['acted', 'no_action', 'asked', 'held', 'failed']);
    assert.equal(v.events.properties.seen.properties.messages.maxItems, 200);
    assert.deepEqual(v.ottistools_pending.properties.status.enum, ['open', 'closed']);
    assert.deepEqual(v.ottistools_reminders.properties.status.enum, ['scheduled', 'fired', 'cancelled', 'expired']);
    assert.deepEqual(v.ottistools_state.properties._id.enum, ['state']);
    // An approval names its action by a string id; pending and reminder ids are open but safe; a talk line is capped.
    assert.deepEqual(v.ottistools_approvals.properties.actionId, { bsonType: 'string', maxLength: 100, minLength: 1 });
    assert.equal(v.ottistools_pending.properties._id.pattern, '^pend:[A-Za-z0-9_-]{1,64}$');
    assert.equal(v.ottistools_reminders.properties._id.pattern, '^rem:[A-Za-z0-9_-]{1,64}$');
    assert.equal(v.ottistools_talk.properties.text.maxLength, 4000);
    // Every talk line names its panel user: the tools make an event only for the owner user's (section 7).
    assert.deepEqual(v.ottistools_talk.required, ['at', 'userId']);
    assert.deepEqual(v.ottistools_talk.properties.userId, { bsonType: 'string', maxLength: 100, minLength: 1 });
    for (const [name, schema] of Object.entries(v)) {
      assert.equal(schema.bsonType, 'object', name);
      assert.notEqual(schema.additionalProperties, false, `${name} stays open`);
    }
  });

  test('the audit backstop: top-level text fields are refused (the guard is ajv in the service, which builds every entry)', () => {
    assert.deepEqual(tools.validators.ottistools_audit.not.anyOf.map((b) => b.required[0]), ['text', 'body', 'caption', 'quoted']);
  });
});

describe('mongo-init roles for the tools service and the loop', () => {
  test('ottisTools: exactly section 14, on both databases; no remove, index, validator or drop; the audit insert-only, the Stop switch find-only', () => {
    const commands = runInit();
    const role = commands.find((c) => c.createRole === 'ottisTools');
    assert.ok(role, 'init.js creates the ottisTools role');
    assert.deepEqual(commands.find((c) => c.createUser === 'ottis_tools').roles, [{ role: 'ottisTools', db: 'admin' }]);
    const privs = privilegesOf(role);
    assert.deepEqual([...privs.keys()].sort(), DBS);
    for (const db of DBS) {
      const expected = new Map([
        ['', ['listCollections']],
        ...[...Object.keys(POLICY), POLICY_META].map((c) => [c, ['find']]),
        [PANEL_LIST.betterAuth.apikey, ['find']],
        [PANEL_LIST.betterAuth.user, ['find']],
        [PANEL_LIST.panel.alerts, ['insert']],
        [PANEL_LIST.panel.presence, ['find']],
        // Intake takes new events from a change stream (section 4.2): Mongo needs find and changeStream.
        ['events', ['changeStream', 'find', 'insert', 'update']],
        ['box_state', ['find', 'insert', 'update']],
        ...OWN.map((c) => [c, c === 'ottistools_audit' ? ['insert'] : c === 'ottistools_state' ? ['find'] : ['find', 'insert', 'update']]),
      ]);
      assert.deepEqual(Object.fromEntries(privs.get(db)), Object.fromEntries(expected), db);
      // Not the accounts, sessions or 2FA secrets; not the panel's audit; not the applied record.
      for (const c of [PANEL_LIST.betterAuth.account, PANEL_LIST.betterAuth.session, PANEL_LIST.betterAuth.twoFactor, PANEL_LIST.panel.audit, POLICY_APPLIED]) assert.ok(!privs.get(db).has(c), c);
      const all = [...privs.get(db).values()].flat();
      for (const a of NEVER) assert.ok(!all.includes(a), `${db}: ${a}`);
    }
  });

  test('ottisLoop: find, insert and update on box_state, find on the view loop_names, nothing else (no events, no persons)', () => {
    const commands = runInit();
    const role = commands.find((c) => c.createRole === 'ottisLoop');
    assert.ok(role, 'init.js creates the ottisLoop role');
    assert.deepEqual(commands.find((c) => c.createUser === 'ottis_loop').roles, [{ role: 'ottisLoop', db: 'admin' }]);
    const privs = privilegesOf(role);
    assert.deepEqual([...privs.keys()].sort(), DBS);
    for (const db of DBS) {
      assert.deepEqual(Object.fromEntries(privs.get(db)), { box_state: ['find', 'insert', 'update'], [TOOLS_LIST.views.loopNames]: ['find'] }, db);
    }
  });

  test('no role but the runtime and the panel (on its own or Better Auth collections) can remove; on the tools collections only the panel may, and only its presence', () => {
    const roles = runInit().filter((c) => c.createRole);
    for (const role of roles) {
      for (const [db, byColl] of privilegesOf(role)) {
        for (const [c, actions] of byColl) {
          if (!actions.includes('remove')) continue;
          assert.ok(['ottisRuntime', 'ottisPanel'].includes(role.createRole), `${role.createRole} removes on ${db}.${c}`);
          assert.ok(!ALL.includes(c), `${role.createRole} removes on ${db}.${c}`);
        }
      }
    }
  });

  test('the roles grant on exactly the listed names (one list for 0007, init.js and this test)', () => {
    const commands = runInit();
    const granted = new Set();
    for (const name of ['ottisTools', 'ottisLoop', 'ottisPanel']) {
      for (const byColl of privilegesOf(commands.find((c) => c.createRole === name)).values()) for (const c of byColl.keys()) granted.add(c);
    }
    const created = new Set(tools.collections);
    for (const c of granted) if (c.startsWith('ottistools_') || c === 'events' || c === 'box_state') assert.ok(created.has(c), `${c} is granted but 0007 does not create it`);
    for (const c of ALL) assert.ok(granted.has(c), `${c} is created but no role grants it`);
  });

  for (const [label, content] of [
    ['missing', null],
    ['empty', ''],
    ['too short', 'short'],
  ]) {
    test(`without usable ottis_tools and ottis_loop secrets (${label}): both users skipped with a log line, the roles and the rest still made`, () => {
      const out = [];
      const commands = runInit({ '/run/secrets/mongo_tools_password': content, '/run/secrets/mongo_loop_password': content }, out);
      for (const u of ['ottis_tools', 'ottis_loop']) {
        assert.ok(!commands.some((c) => c.createUser === u || c.updateUser === u), u);
        assert.ok(out.some((l) => l.startsWith(`user ${u}: skipped (`)), out.join(' | '));
      }
      for (const u of ['ottis', 'ottis_migrate', 'ottis_panel', 'ottis_policy', 'mongot']) assert.ok(commands.some((c) => c.createUser === u), u);
      for (const r of ['ottisTools', 'ottisLoop', 'ottisPanel']) assert.ok(commands.some((c) => c.createRole === r), r);
      assert.equal(out.at(-1), 'mongo-init done');
      assert.ok(!out.join('\n').includes(FAKE_SECRET));
    });
  }

  test('one missing secret skips only its own user', () => {
    const out = [];
    const commands = runInit({ '/run/secrets/mongo_loop_password': '' }, out);
    assert.ok(commands.some((c) => c.createUser === 'ottis_tools'));
    assert.ok(!commands.some((c) => c.createUser === 'ottis_loop'));
    assert.ok(out.includes('user ottis_loop: skipped (OTTIS_MONGO_LOOP_PASSWORD is empty); the loop cannot work until it is set and mongo-init runs again'));
  });

  for (const [label, content] of [
    ['missing', null],
    ['empty', ''],
    ['too short', 'short'],
  ]) {
    test(`a blanked password never leaves a working user (${label}): an existing ottis_tools, ottis_loop or ottis_policy loses its roles`, () => {
      const out = [];
      const blank = { '/run/secrets/mongo_tools_password': content, '/run/secrets/mongo_loop_password': content, '/run/secrets/mongo_policy_password': content };
      const commands = runInit(blank, out, { existingUsers: ['ottis_tools', 'ottis_loop', 'ottis_policy'] });
      for (const u of ['ottis_tools', 'ottis_loop', 'ottis_policy']) {
        const sent = commands.filter((c) => c.createUser === u || c.updateUser === u);
        assert.deepEqual(sent, [{ updateUser: u, roles: [] }], u);
        assert.ok(out.some((l) => l.startsWith(`user ${u}: skipped (`) && l.includes('it exists, so its roles were removed')), out.join(' | '));
      }
      assert.equal(out.at(-1), 'mongo-init done');
      assert.ok(!out.join('\n').includes(FAKE_SECRET));
    });
  }

  test('an existing user with a usable password gets its password and role back', () => {
    const commands = runInit({}, [], { existingUsers: ['ottis_tools', 'ottis_loop'] });
    for (const [u, role] of [['ottis_tools', 'ottisTools'], ['ottis_loop', 'ottisLoop']]) {
      const sent = commands.filter((c) => c.createUser === u || c.updateUser === u);
      assert.equal(sent.length, 1, u);
      assert.ok(typeof sent[0].pwd === 'string' && sent[0].pwd.length >= 16, u);
      assert.deepEqual(sent[0].roles, [{ role, db: 'admin' }], u);
    }
  });

  const SECRET = (name) => `/run/secrets/${name}`;
  const SHARED = 'fake-shared-password-abcdefghij';
  for (const [label, same, skipped, names] of [
    ['the tools password is the panel one', ['mongo_tools_password', 'mongo_panel_password'], ['ottis_tools'], 'OTTIS_MONGO_PANEL_PASSWORD'],
    ['the loop password is the root one', ['mongo_loop_password', 'mongo_root_password'], ['ottis_loop'], 'OTTIS_MONGO_ROOT_PASSWORD'],
    ['the tools and loop passwords are the same', ['mongo_tools_password', 'mongo_loop_password'], ['ottis_tools', 'ottis_loop'], null],
    ['the policy password is the tools one', ['mongo_policy_password', 'mongo_tools_password'], ['ottis_policy', 'ottis_tools'], null],
  ]) {
    test(`a password shared with another user is refused: ${label}`, () => {
      const out = [];
      const commands = runInit(Object.fromEntries(same.map((n) => [SECRET(n), SHARED])), out, { existingUsers: skipped });
      for (const u of skipped) {
        assert.deepEqual(commands.filter((c) => c.createUser === u || c.updateUser === u), [{ updateUser: u, roles: [] }], u);
        const line = out.find((l) => l.startsWith(`user ${u}: skipped (`));
        assert.match(line, /is the same password as .*; each user needs its own/);
        if (names) assert.ok(line.includes(names), line);
      }
      // The others still run, and no password is printed.
      for (const u of ['ottis', 'ottis_migrate', 'ottis_panel', 'mongot']) assert.ok(commands.some((c) => c.createUser === u), u);
      assert.equal(out.at(-1), 'mongo-init done');
      assert.ok(!out.join('\n').includes(SHARED) && !out.join('\n').includes(FAKE_SECRET));
    });
  }

  test('two required passwords that are the same stop the run before any user changes, naming the variables only', () => {
    const out = [];
    assert.throws(() => runInit({ [SECRET('mongo_app_password')]: SHARED, [SECRET('mongo_migrate_password')]: SHARED }, out), /quit\(1\)/);
    assert.ok(out.includes('OTTIS_MONGO_APP_PASSWORD and OTTIS_MONGO_MIGRATE_PASSWORD in .env are the same password; each user needs its own'), out.join(' | '));
    assert.ok(!out.join('\n').includes(SHARED));
  });

  for (const [label, edit] of [
    ['a tools name that is a policy collection', (l) => ({ ...l, tools: { ...l.tools, actions: 'rules' } })],
    ['a tools name without the ottistools_ prefix', (l) => ({ ...l, tools: { ...l.tools, talk: 'talk' } })],
    ['a shared name that is a panel collection', (l) => ({ ...l, shared: { ...l.shared, events: 'ottismanager_audit' } })],
    ['a name listed twice', (l) => ({ ...l, tools: { ...l.tools, media: 'ottistools_actions' } })],
    ['no audit entry', (l) => ({ ...l, tools: Object.fromEntries(Object.entries(l.tools).filter(([k]) => k !== 'audit')) })],
    ['no shared section', (l) => ({ tools: l.tools })],
    ['no views section', (l) => ({ shared: l.shared, tools: l.tools })],
    ['a view named as a collection', (l) => ({ ...l, views: { ...l.views, loopNames: 'persons' } })],
    ['a view named as a tools collection', (l) => ({ ...l, views: { ...l.views, listenEvents: 'events' } })],
    ['a view with a reserved prefix', (l) => ({ ...l, views: { ...l.views, listenEvents: 'ottistools_events' } })],
    ['a view listed twice', (l) => ({ ...l, views: { ...l.views, loopNames: 'listen_events' } })],
  ]) {
    test(`mongo-init stops on a bad tools list: ${label}`, () => {
      const files = { '/ottis-infra/tools-collections.json': JSON.stringify(edit(TOOLS_LIST)) };
      assert.throws(() => runInit(files), /quit\(1\)/);
    });
  }
});

describe('compose and the env template', () => {
  const compose = read('../../docker-compose.yml');
  const block = (service) => {
    const start = compose.indexOf(`\n  ${service}:\n`);
    assert.ok(start >= 0, service);
    const next = compose.slice(start + 1).search(/\n {2}[a-z][a-z0-9-]*:\n/);
    return compose.slice(start, next < 0 ? undefined : start + 1 + next);
  };

  test('mongo-init gets both optional secrets and the tools list, read-only; the panel gets neither secret', () => {
    const init = block('mongo-init');
    // Its comment says what Compose does: an unset variable fails, an empty one skips the user.
    const comment = compose.slice(compose.lastIndexOf('\n\n', compose.indexOf('\n  mongo-init:\n')), compose.indexOf('\n  mongo-init:\n'));
    assert.match(comment, /an EMPTY one skips that user/);
    assert.match(comment, /an UNSET one stops\n {2}# Compose from creating this container/);
    for (const s of ['mongo_tools_password', 'mongo_loop_password']) assert.match(init, new RegExp(`\\n {6}- ${s}\\n`));
    assert.match(init, /- \.\/db\/tools-collections\.json:\/ottis-infra\/tools-collections\.json:ro\n/);
    assert.match(compose, /\n {2}mongo_tools_password:\n {4}environment: OTTIS_MONGO_TOOLS_PASSWORD\n/);
    assert.match(compose, /\n {2}mongo_loop_password:\n {4}environment: OTTIS_MONGO_LOOP_PASSWORD\n/);
    const panel = block('panel');
    assert.ok(!/mongo_(tools|loop)_password/.test(panel));
  });

  test('.env.example names both variables, empty, and says they must be present', () => {
    const example = read('../../.env.example');
    assert.match(example, /Both lines must be present,\n# even if empty: an unset variable stops Compose from creating mongo-init/);
    assert.match(example, /^OTTIS_MONGO_TOOLS_PASSWORD=$/m);
    assert.match(example, /^OTTIS_MONGO_LOOP_PASSWORD=$/m);
  });
});
