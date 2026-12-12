// Panel: one list of panel collections (db/panel-collections.json). The Better Auth configuration, migrations 0004, 0005 and 0007 and the Mongo role ottisPanel
// (infra/mongo/init.js in a sandbox with fake mongosh globals) must use exactly that list, plus the panel's grants on the tools collections
// (docs/phase-2b.md §14) and the ottisPolicy role (docs/phase-2.md §7).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import migration from '../../db/migrations/0004-panel-collections.js';
import proposals from '../../db/migrations/0005-proposals.js';
import tools from '../../db/migrations/0007-tools-collections.js';
import { COLLECTIONS as POLICY, POLICY_APPLIED, POLICY_META } from '../../db/collections.js';
import { authOptions } from '../../panel/lib/server/auth-options.ts';
import { ALL_PANEL_COLLECTIONS, POLICY_COLLECTIONS } from '../../panel/lib/server/collections.ts';
import { FAKE_SECRET, PANEL_LIST as list, TOOLS_LIST, runInit } from '../infra/run-init.js';

const listed = [...Object.values(list.betterAuth), ...Object.values(list.panel)].sort();
const panelRequire = createRequire(new URL('../../panel/package.json', import.meta.url));
const { getAuthTables } = panelRequire('better-auth/db');

const POLICY_SECRET = '/run/secrets/mongo_policy_password';
// What the panel may do on the tools service's collections (docs/phase-2b.md, sections 3, 7 and 14).
// Nothing on events: the tools make the event of each talk line.
const PANEL_ON_TOOLS = {
  [TOOLS_LIST.tools.talk]: ['find', 'insert'],
  [TOOLS_LIST.tools.approvals]: ['find', 'update'],
  [TOOLS_LIST.tools.state]: ['find', 'update'],
  [TOOLS_LIST.tools.audit]: ['find'],
};

describe('panel collections: one list', () => {
  test('names are prefixed, distinct, and none is a policy collection', () => {
    assert.equal(new Set(listed).size, listed.length);
    for (const n of Object.values(list.betterAuth)) assert.match(n, /^betterauth_[a-z_]+$/);
    for (const n of Object.values(list.panel)) assert.match(n, /^ottismanager_[a-z_]+$/);
    assert.ok(list.panel.audit === 'ottismanager_audit' && list.panel.alerts === 'ottismanager_alerts');
    for (const n of listed) assert.ok(!(n in POLICY), n);
    assert.deepEqual([...ALL_PANEL_COLLECTIONS].sort(), listed);
    assert.deepEqual([...POLICY_COLLECTIONS].sort(), Object.keys(POLICY).sort());
  });

  test("Better Auth's tables (user, session, account, verification and every plugin's) are exactly the betterauth_ names", () => {
    const opts = authOptions({ secret: 'x'.repeat(88), baseURL: 'http://localhost:4784', trustedOrigins: [] });
    const tables = getAuthTables(opts);
    const models = Object.values(tables).map((t) => t.modelName).sort();
    assert.deepEqual(models, Object.values(list.betterAuth).sort());
  });

  test('migrations 0004, 0005 and 0007 create exactly the listed collections (and 0005 the policy version and the applied record)', () => {
    const policyOwn = (c) => c !== POLICY_META && c !== POLICY_APPLIED;
    // 0007 creates the tools' collections and, of the panel's, presence only (0004 is applied and frozen).
    const panelOf0007 = tools.collections.filter((c) => c.startsWith('ottismanager_') || c.startsWith('betterauth_'));
    assert.deepEqual(panelOf0007, [list.panel.presence]);
    const created = [...migration.collections, ...proposals.collections, ...panelOf0007].filter(policyOwn).sort();
    assert.deepEqual(created, listed);
    const indexed = [...Object.keys(migration.indexes), ...Object.keys(proposals.indexes), ...Object.keys(tools.indexes).filter((c) => panelOf0007.includes(c))];
    assert.deepEqual(indexed.filter(policyOwn).sort(), listed);
    // Presence pings go after a day.
    assert.deepEqual(tools.indexes[list.panel.presence], [{ name: 'at_ttl_1d', key: { at: 1 }, expireAfterSeconds: 24 * 60 * 60 }]);
    assert.ok(proposals.collections.includes(POLICY_META) && proposals.collections.includes(POLICY_APPLIED));
    // The applied record outlives the proposals it records (both 180 days; the record counts from the apply).
    const ttl = (specs) => specs.find((i) => i.expireAfterSeconds !== undefined).expireAfterSeconds;
    assert.ok(ttl(proposals.indexes[POLICY_APPLIED]) >= ttl(proposals.indexes.ottismanager_proposals));
    assert.equal(list.panel.proposals, 'ottismanager_proposals');
  });

  test("the ottisPanel role: read-only on the policy, document access on exactly the listed names, the tools' collections as section 14 says, both databases", () => {
    const role = runInit().find((c) => c.createRole === 'ottisPanel');
    assert.ok(role, 'init.js creates the ottisPanel role');
    const user = runInit().find((c) => c.createUser === 'ottis_panel');
    assert.deepEqual(user.roles, [{ role: 'ottisPanel', db: 'admin' }]);
    for (const db of ['ottis', 'ottis_test']) {
      const privs = role.privileges.filter((p) => p.resource.db === db);
      const byColl = new Map(privs.map((p) => [p.resource.collection, p.actions]));
      // Database level: list collections and search indexes (mongot health), nothing that writes.
      assert.deepEqual([...byColl.get('')].sort(), ['listCollections', 'listSearchIndexes']);
      for (const c of Object.keys(POLICY)) assert.deepEqual(byColl.get(c), ['find'], `${db}.${c}`);
      // The policy version and the applied record: read only.
      assert.deepEqual(byColl.get(POLICY_META), ['find'], `${db}.${POLICY_META}`);
      assert.deepEqual(byColl.get(POLICY_APPLIED), ['find'], `${db}.${POLICY_APPLIED}`);
      const docColls = [...byColl.keys()].filter((c) => c !== '' && !(c in POLICY) && c !== POLICY_META && c !== POLICY_APPLIED && !(c in PANEL_ON_TOOLS)).sort();
      assert.deepEqual(docColls, listed, db);
      // Talk lines: insert, never change or remove. Approvals and the Stop switch: update, never
      // insert or remove. The tools' audit: read only. Nothing on the events, the box state or the
      // tools' other collections.
      for (const [c, actions] of Object.entries(PANEL_ON_TOOLS)) assert.deepEqual([...byColl.get(c)].sort(), actions, `${db}.${c}`);
      for (const c of [...Object.values(TOOLS_LIST.shared), ...Object.values(TOOLS_LIST.tools)]) assert.equal(byColl.has(c), c in PANEL_ON_TOOLS, `${db}.${c}`);
      for (const c of listed) {
        const actions = [...byColl.get(c)].sort();
        // The audit log, the alerts and the attempt slots are append-only for the panel (TTL expires them); proposals
        // change status but are never removed by it (TTL too).
        const appendOnly = c === 'ottismanager_audit' || c === 'ottismanager_alerts' || c === 'ottismanager_proposal_attempts';
        const noRemove = c === 'ottismanager_proposals';
        // Presence pings and the step-up records: the default document rights.
        const expected = c.startsWith('betterauth_') ? ['find', 'insert', 'listIndexes', 'remove', 'update'] : appendOnly ? ['find', 'insert'] : noRemove ? ['find', 'insert', 'update'] : ['find', 'insert', 'remove', 'update'];
        assert.deepEqual(actions, expected, `${db}.${c}`);
      }
      const all = privs.flatMap((p) => p.actions);
      for (const a of ['createIndex', 'dropCollection', 'dropDatabase', 'collMod', 'createCollection', 'killCursors']) assert.ok(!all.includes(a), a);
    }
    assert.ok(role.privileges.every((p) => ['ottis', 'ottis_test'].includes(p.resource.db)));
  });
  test('the ottisPolicy role: find, insert and update on the 8 policy collections and the version, find and insert on the applied record, never remove, nothing else', () => {
    const commands = runInit();
    const role = commands.find((c) => c.createRole === 'ottisPolicy');
    assert.ok(role, 'init.js creates the ottisPolicy role');
    assert.deepEqual(commands.find((c) => c.createUser === 'ottis_policy').roles, [{ role: 'ottisPolicy', db: 'admin' }]);
    for (const db of ['ottis', 'ottis_test']) {
      const privs = role.privileges.filter((p) => p.resource.db === db);
      assert.deepEqual(privs.map((p) => p.resource.collection).sort(), [...Object.keys(POLICY), POLICY_META, POLICY_APPLIED].sort(), db);
      for (const p of privs) {
        const expected = p.resource.collection === POLICY_APPLIED ? ['find', 'insert'] : ['find', 'insert', 'update'];
        assert.deepEqual([...p.actions].sort(), expected, `${db}.${p.resource.collection}`);
      }
    }
    assert.ok(role.privileges.every((p) => ['ottis', 'ottis_test'].includes(p.resource.db)));
  });

  test('the runtime user only reads the policy version, and has nothing on the applied record', () => {
    const role = runInit().find((c) => c.createRole === 'ottisRuntime');
    const meta = role.privileges.filter((p) => p.resource.collection === POLICY_META);
    assert.deepEqual(meta.map((p) => [p.resource.db, [...p.actions].sort()]), [['ottis', ['find']]]);
    assert.ok(!role.privileges.some((p) => p.resource.collection === POLICY_APPLIED));
  });

  test('the seed writes as the policy writer: --write connects as ottis_policy, a dry run as the runtime user', () => {
    const src = readFileSync(new URL('../../scripts/seed.mjs', import.meta.url), 'utf8');
    assert.match(src, /write \? \{ username: 'ottis_policy', key: 'OTTIS_MONGO_POLICY_PASSWORD' \} : \{ username: 'ottis', key: 'OTTIS_MONGO_APP_PASSWORD' \}/);
    assert.match(src, /connect\(opts\.write === true\)/);
  });

  for (const [label, content] of [
    ['missing', null],
    ['empty', ''],
    ['too short', 'short'],
  ]) {
    test(`mongo-init without a usable ottis_policy secret (${label}): skips that user with a log line, finishes the rest`, () => {
      const out = [];
      const commands = runInit({ [POLICY_SECRET]: content }, out);
      assert.ok(!commands.some((c) => c.createUser === 'ottis_policy' || c.updateUser === 'ottis_policy'));
      // The rest still runs: every other user, and the role (so a later run only adds the user).
      for (const u of ['ottis', 'ottis_migrate', 'ottis_panel', 'mongot']) assert.ok(commands.some((c) => c.createUser === u), u);
      assert.ok(commands.some((c) => c.createRole === 'ottisPolicy'));
      const line = out.find((l) => l.startsWith('user ottis_policy: skipped'));
      assert.ok(line, out.join(' | '));
      assert.equal(out.at(-1), 'mongo-init done');
      // No secret in the log.
      assert.ok(!out.join('\n').includes(FAKE_SECRET));
    });
  }
});
