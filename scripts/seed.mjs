// Seeds the local Ottis database from today's files (docs/phase-1.md §8).
//   pnpm seed            dry run: plan, checks, compare with the database (read only); writes the
//                        plan to data/seed-plan.local.md
//   pnpm seed --write    the same, then, only if writeBlockers finds nothing, one transaction
//                        (db/policy-write.js) that redoes the comparison and checks on its snapshot
//                        and writes only what the plan file says: inserts new documents, updates the
//                        seed-owned fields of changed ones (never runtime fields, never a delete),
//                        bumps the policy version, then loads the policy back
// Options: --config <file> --routes <file> (both required: the previous listener's config and route map)
//   --manual <file> --out <file>
//   defaults: seed/manual.local.json, data/seed-plan.local.md. --out must be inside the repo and git-ignored.
// A dry run connects as `ottis` (.env: OTTIS_BIND, OTTIS_MONGO_PORT, OTTIS_MONGO_APP_PASSWORD);
// --write as `ottis_policy` (OTTIS_MONGO_POLICY_PASSWORD, infra/mongo/init.js).
// The terminal shows counts and codes only; ids and details go to the local plan file.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { defaultRules } from '../rules/index.js';
import { loadPolicy } from '../db/load-policy.js';
import { COLLECTIONS as DB_COLLECTIONS } from '../db/collections.js';
import {
  checkPlannedState,
  checkState,
  compareWithStored,
  lockedInDatabase,
  maskText,
  mergeState,
  planSeed,
  renderPlan,
  spotChecks,
  validatePlan,
  writeBlockers,
  writeOps,
} from '../seed/index.js';
import { readEnv } from './lib/env.mjs';
import { PolicyWriteRefused, readStored, writePolicy } from '../db/policy-write.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const DB_NAME = 'ottis';

function parseArgs(argv) {
  const opts = {
    write: false,
    config: null,
    routes: null,
    manual: 'seed/manual.local.json',
    out: 'data/seed-plan.local.md',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') opts.write = true;
    else if (['--config', '--routes', '--manual', '--out'].includes(a) && argv[i + 1]) opts[a.slice(2)] = argv[++i];
    else {
      console.error(`seed: unknown option ${a.startsWith('--') ? a : '(a value)'}`);
      process.exit(2);
    }
  }
  for (const k of ['config', 'routes']) {
    if (!opts[k]) {
      console.error(`seed: --${k} <file> is required (usage: pnpm seed --config <file> --routes <file> [--manual <file>] [--out <file>] [--write])`);
      process.exit(2);
    }
  }
  return opts;
}

const abs = (p) => (isAbsolute(p) ? p : resolve(ROOT, p));
const say = (s = '') => console.log(maskText(s));

/** The plan file holds names: it must be inside the repo and git-ignored, or nothing runs. */
function planPath(path) {
  const full = abs(path);
  const rel = relative(ROOT, full).replaceAll('\\', '/');
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    console.error('seed: --out must be a file inside the repo (and git-ignored)');
    process.exit(2);
  }
  try {
    execFileSync('git', ['check-ignore', '-q', rel], { cwd: ROOT, stdio: 'ignore' });
  } catch {
    console.error(`seed: ${rel} is not git-ignored; refusing to write the plan there`);
    process.exit(2);
  }
  return { full, rel };
}

function writePlan(out, text) {
  planPath(out.rel); // checked again right before writing
  mkdirSync(dirname(out.full), { recursive: true });
  writeFileSync(out.full, text, 'utf8');
  return { written: true, ignored: true };
}

function readSource(path, label, optional = false) {
  let bytes;
  try {
    bytes = readFileSync(abs(path));
  } catch (e) {
    if (optional && e.code === 'ENOENT') return { data: undefined, sha: '(missing)', label };
    console.error(`seed: cannot read ${label} (${e.code ?? e.name})`);
    process.exit(1);
  }
  try {
    return { data: JSON.parse(bytes.toString('utf8')), sha: createHash('sha256').update(bytes).digest('hex'), label };
  } catch (e) {
    console.error(`seed: ${label} is not valid JSON (${e.name})`);
    process.exit(1);
  }
}

/** Who the seed connects as: the policy writer for --write, the runtime user (find only) otherwise. */
const seedUser = (write) => (write ? { username: 'ottis_policy', key: 'OTTIS_MONGO_POLICY_PASSWORD' } : { username: 'ottis', key: 'OTTIS_MONGO_APP_PASSWORD' });

async function connect(write) {
  const user = seedUser(write);
  const env = readEnv(new URL('../.env', import.meta.url), ['OTTIS_BIND', 'OTTIS_MONGO_PORT', user.key]);
  if (!env.OTTIS_BIND || !env.OTTIS_MONGO_PORT || !env[user.key]) throw new Error(`OTTIS_BIND, OTTIS_MONGO_PORT and ${user.key} must be set in .env`);
  // directConnection (replica-set member advertised as mongo:27017); the password is a driver option, never in the URI
  const client = new MongoClient(`mongodb://${env.OTTIS_BIND}:${env.OTTIS_MONGO_PORT}/${DB_NAME}?directConnection=true`, {
    auth: { username: user.username, password: env[user.key] },
    authSource: 'admin',
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await client.connect();
  } catch (e) {
    await client.close().catch(() => {});
    throw e;
  }
  return client;
}

/** One transaction for every write and the version bump (db/policy-write.js); then the policy is loaded back. */
async function runWrite(client, expected, recheck, now) {
  const { counts } = await writePolicy(client, DB_NAME, { collections: Object.keys(DB_COLLECTIONS), expected, recheck, by: { kind: 'seed' }, now });
  let loaded;
  try {
    const { ruleset } = await loadPolicy(client.db(DB_NAME));
    loaded = { ok: true, version: ruleset.version };
  } catch (e) {
    loaded = { ok: false, error: maskText(e.message) };
  }
  return { counts, loaded };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const out = planPath(opts.out);
  const config = readSource(opts.config, basename(opts.config));
  const routes = readSource(opts.routes, basename(opts.routes));
  const manual = readSource(opts.manual, basename(opts.manual), true);

  const now = new Date().toISOString();
  const defaults = defaultRules();
  const plan = planSeed({ config: config.data, routes: routes.data, manual: manual.data }, { defaults, now });
  const validation = validatePlan(plan.docs);
  const checks = await checkPlannedState(plan.docs, defaults, now);
  let spot = null;
  if (checks.directory.ok) {
    try {
      spot = spotChecks(plan.docs, defaults, now);
    } catch {
      spot = null;
    }
  }

  let client = null;
  let comparison = null;
  let merged = null;
  let locked = null;
  let database = { ok: false, detail: 'not connected' };
  let write = null;
  let refused = null;
  let refusedCode = null;
  let blockers;
  const owned = new Set(defaults.filter((r) => r.locked === true).map((r) => r._id));
  /** The comparison with a stored state, and the checks on the state the write would leave. */
  const assess = async (stored) => {
    const c = compareWithStored(plan.docs, stored, { owned });
    return { comparison: c, merged: await checkState(mergeState(stored, c, now), now), locked: lockedInDatabase(stored, defaults) };
  };
  const sources = [config, routes, manual].map((s) => ({ label: s.label, sha: s.sha }));
  try {
    try {
      client = await connect(opts.write === true);
      ({ comparison, merged, locked } = await assess(await readStored(client.db(DB_NAME), Object.keys(DB_COLLECTIONS))));
      database = { ok: true, detail: `database \`${DB_NAME}\` as \`${seedUser(opts.write === true).username}\` (read; written only through db/policy-write.js)` };
    } catch (e) {
      database = { ok: false, detail: `not reachable (${e.name})` };
    }

    const decide = (planFile, assessed) => {
      const a = assessed ?? { comparison, merged, locked };
      return writeBlockers({ warnings: plan.warnings, validation, planned: checks, database, comparison: a.comparison, merged: a.merged, locked: a.locked, spot, planFile });
    };
    // the plan file is written before --write is decided
    const render = (w, b, r = null) => renderPlan({ now, write: w, refused: r, sources, database, comparison, plan, validation, checks, merged, locked, spot, defaults, blockers: b });
    const planFile = writePlan(out, render(null, decide({ written: true, ignored: true })));
    blockers = decide(planFile);
    if (opts.write && !blockers.length) {
      // inside the transaction: the same decision, on what the database holds then
      const recheck = async (stored) => {
        const a = await assess(stored);
        return { ops: writeOps(a.comparison, now), blockers: decide(planFile, a) };
      };
      try {
        write = await runWrite(client, writeOps(comparison, now), recheck, now);
      } catch (e) {
        if (!(e instanceof PolicyWriteRefused)) throw e;
        refused = e.message.replace(/^policy write refused: /, '');
        refusedCode = e.code;
      }
      writePlan(out, render(write, blockers, refused));
    }
  } finally {
    await client?.close();
  }

  // terminal: counts and codes only
  say(`seed: ${write ? 'WRITE' : 'dry run, nothing written to the database'}`);
  say(`  database: ${database.ok ? `compared (as ${seedUser(opts.write === true).username})` : database.detail}`);
  say('  collection   planned  new  changed  kept  unchanged  stale  owned');
  for (const [coll, list] of Object.entries(plan.docs)) {
    const r = comparison?.[coll];
    const row = [list.length, r ? r.new.length : list.length, r ? r.changed.length : 0, r ? r.kept.length : 0, r ? r.unchanged.length : 0, r ? r.stale.length : 0, r ? r.owned.length : 0];
    say(`  ${coll.padEnd(11)} ${row.map((n, i) => String(n).padStart([7, 5, 8, 5, 10, 6, 6][i])).join(' ')}`);
  }
  const state = (c) => (c ? `${c.ok ? 'ok' : 'FAILED'} (ruleset errors ${c.ruleset.length}, directory ${c.directory.ok ? 'ok' : 'failed'}, problems ${c.problems.length}, loader ${c.loader.ok ? 'ok' : 'failed'})` : 'not run');
  say(`  validation errors: ${validation.length}`);
  say(`  planned state: ${state(checks)}`);
  say(`  merged state: ${state(merged)}`);
  say(`  locked rules in the database: ${locked ? `${locked.present} of ${locked.expected}` : 'unknown'}`);
  say(`  spot checks: ${spot ? `${spot.ok} of ${spot.total} as expected` : 'not run'}`);
  const grants = plan.docs.grants ?? [];
  const assumed = plan.warnings.filter((w) => w.code === 'grant-permanent-assumed').length;
  say(`  permanent grants: ${grants.filter((g) => g.validUntil === null).length} of ${grants.length} (${assumed} assumed)`);
  const byCode = new Map();
  for (const w of plan.warnings) {
    const k = `${w.code}${w.severity === 'blocking' ? ' (blocking)' : ''}`;
    byCode.set(k, (byCode.get(k) ?? 0) + 1);
  }
  say(`  warnings: ${plan.warnings.length} (${plan.warnings.filter((w) => w.severity === 'blocking').length} blocking)`);
  for (const [code, n] of [...byCode].sort((a, b) => (a[0] < b[0] ? -1 : 1))) say(`    ${code} x${n}`);
  if (write) {
    say(`  written: ${Object.entries(write.counts).map(([c, n]) => `${c} ${n}`).join(', ')}`);
    say(`  loadPolicy: ${write.loaded.ok ? `ok, ruleset version ${write.loaded.version.slice(0, 16)}` : 'FAILED'}`);
  } else if (refused && refusedCode === 'version-missing') {
    say(`  write: refused inside the transaction (${refused}): the policy version document is missing; nothing written. Run pnpm migrate first.`);
  } else if (refused) {
    say(`  write: refused inside the transaction (${refused}): the database changed after it was read; nothing written. Run the seed again.`);
  } else {
    say(`  write: ${blockers.length ? `${opts.write ? 'refused' : 'would be refused'} (${blockers.join(', ')})` : opts.write ? 'not run' : 'would be allowed'}`);
  }
  say(`plan: ${out.rel}`);
  if (validation.length || !checks.ok || (opts.write && !write) || (write && !write.loaded.ok)) process.exitCode = 1;
}

main().catch((e) => {
  console.error(`seed: failed (${e?.name ?? 'Error'})`);
  process.exitCode = 1;
});
