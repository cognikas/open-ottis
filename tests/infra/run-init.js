// Runs infra/mongo/init.js in a sandbox with fake mongosh globals and returns the commands it sent. Fake secrets only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

export const PANEL_LIST = JSON.parse(read('../../db/panel-collections.json'));
export const TOOLS_LIST = JSON.parse(read('../../db/tools-collections.json'));
// Every fake secret starts with this; each file gets its own (users must not share a password).
export const FAKE_SECRET = 'fake-secret-value-';
const INIT = read('../../infra/mongo/init.js');

/**
 * files: path -> content, or null for a missing file; any other /run/secrets/<name> file is
 * FAKE_SECRET + <name> + a pad. The two collection lists are mounted unless overridden. Prints go
 * to `out`; quit() throws. existingUsers: the users mongod already has (updated, not created).
 */
export function runInit(files = {}, out = [], { existingUsers = [] } = {}) {
  const commands = [];
  const all = {
    '/ottis-infra/panel-collections.json': JSON.stringify(PANEL_LIST),
    '/ottis-infra/tools-collections.json': JSON.stringify(TOOLS_LIST),
    ...files,
  };
  const fakeFs = {
    readFileSync: (p) => {
      if (all[p] === null) throw new Error(`ENOENT: no such file or directory, open '${p}'`);
      return all[p] ?? `${FAKE_SECRET}${p.split('/').pop()}-abcdefghij`;
    },
  };
  const admin = {
    auth: () => true,
    adminCommand: (c) => (c.hello ? { isWritablePrimary: true } : { ok: 1 }),
    getRole: () => null,
    getUser: (name) => (existingUsers.includes(name) ? { user: name } : null),
    runCommand: (c) => {
      commands.push(c);
      return { ok: 1 };
    },
  };
  const sandbox = {
    require: (m) => (m === 'fs' ? fakeFs : assert.fail(`unexpected require ${m}`)),
    Mongo: class {
      getDB() {
        return admin;
      }
    },
    print: (s) => out.push(String(s)),
    quit: (code) => {
      throw new Error(`quit(${code}): ${out.join(' | ')}`);
    },
    sleep: () => undefined,
  };
  vm.runInNewContext(INIT, sandbox, { filename: 'init.js' });
  // Plain objects of this realm (the sandbox's have other prototypes).
  return JSON.parse(JSON.stringify(commands));
}

/** A role's privileges as db -> collection ('' for the database) -> sorted actions. */
export function privilegesOf(role) {
  const out = new Map();
  for (const { resource, actions } of role.privileges) {
    if (!out.has(resource.db)) out.set(resource.db, new Map());
    const byColl = out.get(resource.db);
    assert.ok(!byColl.has(resource.collection), `one privilege per collection: ${resource.db}.${resource.collection}`);
    byColl.set(resource.collection, [...actions].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));
  }
  return out;
}
