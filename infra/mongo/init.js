// One-shot, idempotent setup (mongosh --nodb --file): replica set, wait for PRIMARY, then the users
// and roles (created, or password and roles reset). Passwords come from /run/secrets/* and are never printed.

const fs = require('fs');

function secret(name) {
  const raw = fs.readFileSync(`/run/secrets/${name}`, 'utf8');
  // Strip one trailing newline only.
  return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

const rootPwd = secret('mongo_root_password');
const appPwd = secret('mongo_app_password');
const mongotPwd = secret('mongot_password');
const migratePwd = secret('mongo_migrate_password');
const panelPwd = secret('mongo_panel_password');

const usable = (v) => v.length >= 16 && v !== 'change-me';
const REQUIRED = [
  ['OTTIS_MONGO_ROOT_PASSWORD', rootPwd],
  ['OTTIS_MONGO_APP_PASSWORD', appPwd],
  ['OTTIS_MONGOT_PASSWORD', mongotPwd],
  ['OTTIS_MONGO_MIGRATE_PASSWORD', migratePwd],
  ['OTTIS_MONGO_PANEL_PASSWORD', panelPwd],
];
for (const [name, v] of REQUIRED) {
  if (!usable(v)) {
    print(`${name} in .env must be at least 16 characters and not "change-me"`);
    quit(1);
  }
}
// Each user has its own password: two required ones that are the same stop the run before any user changes.
REQUIRED.forEach(([name, v], i) => {
  const same = REQUIRED.slice(i + 1).find(([, w]) => w === v);
  if (same) {
    print(`${name} and ${same[0]} in .env are the same password; each user needs its own`);
    quit(1);
  }
});

// Optional users are skipped when their password is unusable or equal to another user's, so mongot
// still starts; a skipped user that exists loses its roles (ensureOptionalUser).
// Returns { envName, pwd } or { envName, skip: <why> }.
function optionalSecret(name, envName) {
  let pwd;
  try {
    pwd = secret(name);
  } catch {
    return { envName, skip: 'its secret file is missing' };
  }
  if (pwd.length === 0) return { envName, skip: `${envName} is empty` };
  if (!usable(pwd)) return { envName, skip: `${envName} must be at least 16 characters and not "change-me"` };
  return { envName, pwd };
}

// Optional: the policy writer, the tools service and loop, the test injector (docs/phase-2b.md §14), the listener (docs/phase-3.md §5).
const OPTIONAL = [
  optionalSecret('mongo_policy_password', 'OTTIS_MONGO_POLICY_PASSWORD'),
  optionalSecret('mongo_tools_password', 'OTTIS_MONGO_TOOLS_PASSWORD'),
  optionalSecret('mongo_loop_password', 'OTTIS_MONGO_LOOP_PASSWORD'),
  optionalSecret('mongo_inject_password', 'OTTIS_MONGO_INJECT_PASSWORD'),
  optionalSecret('mongo_listen_password', 'OTTIS_MONGO_LISTEN_PASSWORD'),
];
const ALL_PASSWORDS = [...REQUIRED, ...OPTIONAL.filter((o) => o.pwd !== undefined).map((o) => [o.envName, o.pwd])];
for (const o of OPTIONAL) {
  if (o.pwd === undefined) continue;
  const same = ALL_PASSWORDS.filter(([name, v]) => name !== o.envName && v === o.pwd).map(([name]) => name);
  if (same.length) {
    o.skip = `${o.envName} is the same password as ${same.join(', ')}; each user needs its own`;
    delete o.pwd;
  }
}
const [policyUser, toolsUser, loopUser, injectUser, listenUser] = OPTIONAL;

// Retry helper: up to ~60 s.
function retry(label, fn) {
  let last = '';
  for (let i = 0; i < 30; i++) {
    try {
      return fn();
    } catch (e) {
      last = String(e.message);
      sleep(2000);
    }
  }
  print(`giving up on ${label}: ${last}`);
  quit(1);
}

// Connect straight to the single member (no replica-set discovery, which needs the set to exist).
const admin = retry('connection', () => {
  const conn = new Mongo('mongodb://mongo:27017/?directConnection=true');
  const db = conn.getDB('admin');
  if (!db.auth('root', rootPwd)) throw new Error('root authentication failed');
  return db;
});

// 1. Replica set.
const status = retry('replSetGetStatus', () => {
  try {
    admin.adminCommand({ replSetGetStatus: 1 });
    return 'initiated';
  } catch (e) {
    // NotYetInitialized (94): "no replset config has been received".
    if (e.code === 94 || /no replset config|NotYetInitialized/i.test(String(e.message))) {
      return 'not initiated';
    }
    throw e;
  }
});
if (status === 'not initiated') {
  print('initiating replica set rs0');
  const r = admin.adminCommand({
    replSetInitiate: { _id: 'rs0', members: [{ _id: 0, host: 'mongo:27017' }] },
  });
  if (!r.ok) {
    print(`replSetInitiate failed: ${r.errmsg}`);
    quit(1);
  }
} else {
  print('replica set already initiated');
}

// 2. Wait for PRIMARY (up to 60 s).
let primary = false;
for (let i = 0; i < 60 && !primary; i++) {
  primary = admin.adminCommand({ hello: 1 }).isWritablePrimary === true;
  if (!primary) sleep(1000);
}
if (!primary) {
  print('timed out waiting for PRIMARY');
  quit(1);
}
print('PRIMARY ready');

// 3. Roles and users (created in admin; clients authenticate with authSource=admin).
function must(label, r) {
  if (!r || r.ok !== 1) {
    print(`${label} failed: ${r && r.errmsg}`);
    quit(1);
  }
}

function ensureRole(name, privileges) {
  const exists = !!admin.getRole(name);
  must(`role ${name}`, admin.runCommand({ [exists ? 'updateRole' : 'createRole']: name, privileges, roles: [] }));
  print(`role ${name}: ${exists ? 'updated' : 'created'}`);
}

function ensureUser(name, pwd, roles) {
  const exists = !!admin.getUser(name);
  must(`user ${name}`, admin.runCommand({ [exists ? 'updateUser' : 'createUser']: name, pwd, roles }));
  print(`user ${name}: ${exists ? 'updated' : 'created'}`);
}

// An optional user (optionalSecret): created or reset when its password is usable; otherwise skipped, roles removed if it exists.
function ensureOptionalUser(name, opt, role, unavailable) {
  if (!opt.skip) return ensureUser(name, opt.pwd, [{ role, db: 'admin' }]);
  if (admin.getUser(name)) {
    must(`user ${name}`, admin.runCommand({ updateUser: name, roles: [] }));
    print(`user ${name}: skipped (${opt.skip}); it exists, so its roles were removed; ${unavailable} until it is set and mongo-init runs again`);
  } else {
    print(`user ${name}: skipped (${opt.skip}); ${unavailable} until it is set and mongo-init runs again`);
  }
}

// ottisCollMod: collMod on any collection of ottis (migrations set validators); never dbAdmin/dbOwner there (dropDatabase).
ensureRole('ottisCollMod', [{ resource: { db: 'ottis', collection: '' }, actions: ['collMod'] }]);

// ottisRuntime: what the running app needs on the data collections: no dropCollection, collMod or
// createIndex, nothing on "migrations" or policy_applied; policy_meta read-only.
const DATA_COLLECTIONS = ['chats', 'persons', 'sessions', 'routes', 'rules', 'grants', 'relays', 'settings'];
const POLICY_META = 'policy_meta';
const POLICY_APPLIED = 'policy_applied';
ensureRole('ottisRuntime', [
  { resource: { db: 'ottis', collection: '' }, actions: ['listCollections'] },
  ...DATA_COLLECTIONS.map((collection) => ({
    resource: { db: 'ottis', collection },
    actions: ['find', 'insert', 'update', 'remove', 'listIndexes', 'listSearchIndexes'],
  })),
  { resource: { db: 'ottis', collection: POLICY_META }, actions: ['find'] },
]);

// Runtime user: day-to-day reads and writes on ottis only.
ensureUser('ottis', appPwd, [{ role: 'ottisRuntime', db: 'admin' }]);

// Migration user (pnpm migrate, pnpm test:db, smoke test): readWrite on ottis; dbAdmin on ottis_test only, never on ottis.
ensureUser('ottis_migrate', migratePwd, [
  { role: 'readWrite', db: 'ottis' },
  { role: 'ottisCollMod', db: 'admin' },
  { role: 'readWrite', db: 'ottis_test' },
  { role: 'dbAdmin', db: 'ottis_test' },
]);

// ottisPanel: the panel (docs/phase-1-g.md §8). Read-only on the 8 policy collections, policy_meta
// and policy_applied. listSearchIndexes is granted on the database (mongod 8.3 checks it there).
// Its own collections (db/panel-collections.json) are listed by name: read/write, but audit, alerts
// and attempt slots are insert-only, proposals never removed. No createIndex, collMod or drop. Same on ottis_test.
//
// Phase 2B (docs/phase-2b.md §7, §14): talk lines are insert-only, approvals and the Stop switch
// update-only, the tools' audit read-only, presence pings are default rights; no access to events.
const panelList = JSON.parse(fs.readFileSync('/ottis-infra/panel-collections.json', 'utf8'));
const PANEL_AUTH_COLLECTIONS = Object.values(panelList.betterAuth);
const PANEL_OWN_COLLECTIONS = Object.values(panelList.panel);
for (const name of [...PANEL_AUTH_COLLECTIONS, ...PANEL_OWN_COLLECTIONS]) {
  if (!/^(betterauth|ottismanager)_[a-z_]+$/.test(name) || DATA_COLLECTIONS.includes(name)) {
    print(`panel-collections.json: unexpected collection name ${JSON.stringify(name)}`);
    quit(1);
  }
}

// The tools service's collections (db/tools-collections.json): never a policy, panel or bookkeeping collection (grants are by name).
const toolsList = JSON.parse(fs.readFileSync('/ottis-infra/tools-collections.json', 'utf8'));
const TOOLS_SHARED = Object.values(toolsList.shared || {});
const TOOLS_OWN = Object.values(toolsList.tools || {});
const RESERVED = [...DATA_COLLECTIONS, POLICY_META, POLICY_APPLIED, 'migrations', ...PANEL_AUTH_COLLECTIONS, ...PANEL_OWN_COLLECTIONS];
const toolsName = (name, own) => typeof name === 'string' && (own ? /^ottistools_[a-z_]+$/.test(name) : /^[a-z]+(_[a-z]+)*$/.test(name) && !/^(ottistools|ottismanager|betterauth)_/.test(name));
const toolsNames = [...TOOLS_SHARED, ...TOOLS_OWN];
toolsNames.forEach((name, i) => {
  if (!toolsName(name, i >= TOOLS_SHARED.length) || RESERVED.includes(name) || toolsNames.indexOf(name) !== i) {
    print(`tools-collections.json: unexpected collection name ${JSON.stringify(name)}`);
    quit(1);
  }
});
const EVENTS = toolsList.shared?.events;
const BOX_STATE = toolsList.shared?.boxState;
const TOOLS_AUDIT = toolsList.tools?.audit;
const TOOLS_STATE = toolsList.tools?.state;
const TOOLS_TALK = toolsList.tools?.talk;
const TOOLS_APPROVALS = toolsList.tools?.approvals;
const TOOLS_ACTIONS = toolsList.tools?.actions;
for (const [key, name] of [['shared.events', EVENTS], ['shared.boxState', BOX_STATE], ['tools.audit', TOOLS_AUDIT], ['tools.state', TOOLS_STATE], ['tools.talk', TOOLS_TALK], ['tools.approvals', TOOLS_APPROVALS], ['tools.actions', TOOLS_ACTIONS], ['panel.presence', panelList.panel.presence]]) {
  if (typeof name !== 'string') {
    print(`collection lists: ${key} is missing`);
    quit(1);
  }
}

// The read-only views of migration 0009 (docs/phase-3.md §6): plain names, none a collection's.
const VIEWS = toolsList.views || {};
const LISTEN_SENT_ACTIONS = VIEWS.listenSentActions;
const LISTEN_EVENTS = VIEWS.listenEvents;
const LOOP_NAMES = VIEWS.loopNames;
const viewNames = [LISTEN_SENT_ACTIONS, LISTEN_EVENTS, LOOP_NAMES];
viewNames.forEach((name, i) => {
  const plain = typeof name === 'string' && /^[a-z]+(_[a-z]+)*$/.test(name) && !/^(ottistools|ottismanager|betterauth|system)_/.test(name);
  if (!plain || RESERVED.includes(name) || toolsNames.includes(name) || viewNames.indexOf(name) !== i) {
    print(`tools-collections.json: unexpected or missing view name ${JSON.stringify(name ?? null)}`);
    quit(1);
  }
});

const DOCS = ['find', 'insert', 'update', 'remove'];
const APPEND_ONLY = [panelList.panel.audit, panelList.panel.alerts, panelList.panel.proposalAttempts];
const NO_REMOVE = [panelList.panel.proposals];
const panelActions = (collection) => (APPEND_ONLY.includes(collection) ? ['find', 'insert'] : NO_REMOVE.includes(collection) ? ['find', 'insert', 'update'] : DOCS);
ensureRole(
  'ottisPanel',
  ['ottis', 'ottis_test'].flatMap((db) => [
    { resource: { db, collection: '' }, actions: ['listCollections', 'listSearchIndexes'] },
    ...DATA_COLLECTIONS.map((collection) => ({ resource: { db, collection }, actions: ['find'] })),
    { resource: { db, collection: POLICY_META }, actions: ['find'] },
    { resource: { db, collection: POLICY_APPLIED }, actions: ['find'] },
    ...PANEL_AUTH_COLLECTIONS.map((collection) => ({ resource: { db, collection }, actions: [...DOCS, 'listIndexes'] })),
    ...PANEL_OWN_COLLECTIONS.map((collection) => ({ resource: { db, collection }, actions: panelActions(collection) })),
    { resource: { db, collection: TOOLS_TALK }, actions: ['find', 'insert'] },
    { resource: { db, collection: TOOLS_APPROVALS }, actions: ['find', 'update'] },
    { resource: { db, collection: TOOLS_STATE }, actions: ['find', 'update'] },
    { resource: { db, collection: TOOLS_AUDIT }, actions: ['find'] },
  ]),
);
ensureUser('ottis_panel', panelPwd, [{ role: 'ottisPanel', db: 'admin' }]);

// ottisPolicy: the policy writer (docs/phase-2.md §7, db/policy-write.js), used by an approved
// proposal's apply and the seed's --write. Read/insert/update on the 8 policy collections and the
// version document, read/insert on policy_applied; never remove; no index, validator or drop. Same on ottis_test.
ensureRole(
  'ottisPolicy',
  ['ottis', 'ottis_test'].flatMap((db) => [
    ...[...DATA_COLLECTIONS, POLICY_META].map((collection) => ({ resource: { db, collection }, actions: ['find', 'insert', 'update'] })),
    { resource: { db, collection: POLICY_APPLIED }, actions: ['find', 'insert'] },
  ]),
);
ensureOptionalUser('ottis_policy', policyUser, 'ottisPolicy', 'policy writes stay unavailable');

// ottisTools: the tools service (docs/phase-2b.md §2, §14). Reads policy, version, API keys and users
// (not accounts, sessions or 2FA secrets) and presence pings; inserts alerts; read/insert/update on
// events, box state and its own collections, except audit (insert-only) and the Stop switch (find only);
// changeStream on events. No remove, index, validator or drop. Same on ottis_test.
const TOOLS_DOCS = ['find', 'insert', 'update'];
const toolsActions = (collection) => (collection === TOOLS_AUDIT ? ['insert'] : collection === TOOLS_STATE ? ['find'] : TOOLS_DOCS);
ensureRole(
  'ottisTools',
  ['ottis', 'ottis_test'].flatMap((db) => [
    { resource: { db, collection: '' }, actions: ['listCollections'] },
    ...[...DATA_COLLECTIONS, POLICY_META].map((collection) => ({ resource: { db, collection }, actions: ['find'] })),
    ...[panelList.betterAuth.apikey, panelList.betterAuth.user].map((collection) => ({ resource: { db, collection }, actions: ['find'] })),
    { resource: { db, collection: panelList.panel.alerts }, actions: ['insert'] },
    { resource: { db, collection: panelList.panel.presence }, actions: ['find'] },
    { resource: { db, collection: EVENTS }, actions: [...TOOLS_DOCS, 'changeStream'] },
    { resource: { db, collection: BOX_STATE }, actions: TOOLS_DOCS },
    ...TOOLS_OWN.map((collection) => ({ resource: { db, collection }, actions: toolsActions(collection) })),
  ]),
);
ensureOptionalUser('ottis_tools', toolsUser, 'ottisTools', 'the tools service cannot work');

// ottisLoop: shares the box slot and health (find, insert, update on box_state) and reads the names its
// system prompt lists (the view loop_names, never the persons under it); nothing else. It reaches events
// only through the tools' endpoints. Same on ottis_test.
ensureRole(
  'ottisLoop',
  ['ottis', 'ottis_test'].flatMap((db) => [
    { resource: { db, collection: BOX_STATE }, actions: ['find', 'insert', 'update'] },
    { resource: { db, collection: LOOP_NAMES }, actions: ['find'] },
  ]),
);
ensureOptionalUser('ottis_loop', loopUser, 'ottisLoop', 'the loop cannot work');

// ottisInject: the test injector (scripts/inject-event.mjs). On ottis_test ONLY: insert on events,
// find on the 8 policy collections. Nothing else.
ensureRole('ottisInject', [
  { resource: { db: 'ottis_test', collection: EVENTS }, actions: ['insert'] },
  ...DATA_COLLECTIONS.map((collection) => ({ resource: { db: 'ottis_test', collection }, actions: ['find'] })),
]);
ensureOptionalUser('ottis_inject', injectUser, 'ottisInject', 'nothing can inject test events');

// ottisListen: the listener (harness/listener/main.js, docs/phase-3.md §5, §6). Nothing else: no update,
// remove, index or change stream, nothing on the Stop switch (while stopped, events queue), and no
// collection under the views. The tools confirm a Carlos message it inserts with OpenWA before his trust.
ensureRole(
  'ottisListen',
  ['ottis', 'ottis_test'].flatMap((db) => [
    // its one write: a message the gate admits becomes an event
    { resource: { db, collection: EVENTS }, actions: ['insert'] },
    // loadPolicy reads the 8 policy collections whole
    ...DATA_COLLECTIONS.map((collection) => ({ resource: { db, collection }, actions: ['find'] })),
    // Ottis's sent actions: sent keys (own echoes, quotes of Ottis) and the follow-up window
    { resource: { db, collection: LISTEN_SENT_ACTIONS }, actions: ['find'] },
    // the earlier events the follow-up rule reads: id, chat, sender, addressed, time
    { resource: { db, collection: LISTEN_EVENTS }, actions: ['find'] },
  ]),
);
ensureOptionalUser('ottis_listen', listenUser, 'ottisListen', 'the listener cannot work');

// mongot's sync user: searchCoordinator.
ensureUser('mongot', mongotPwd, [{ role: 'searchCoordinator', db: 'admin' }]);

print('mongo-init done');
