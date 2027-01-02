// The 2B test run (docs/phase-2b.md §12): the scenarios through the loop core and the tools.
//
//   node scripts/loop-2b.mjs --dry-run [--only id,id] [--out report.json]
//       Against fakes (tools app in process on ottis_test, fake OpenWA, scripted model). Never
//       reads the box key or address; connects only to 127.0.0.1 and the local Mongo.
//
//   node scripts/loop-2b.mjs --live --carlos-go [--only id,id] [--out report.json] [--any-hour]
//       The real run; --carlos-go says the owner gave a separate go. The test stack (docker-compose.yml,
//       profile test-loop) must be up; the box is reached through harness/box.
//       Budget: one call in flight, effort low, at most 250 loop calls, 30 summary calls, 45 minutes.
//
// Reads .env by name, never printing values: OTTIS_BIND, OTTIS_MONGO_PORT, OTTIS_MONGO_MIGRATE_PASSWORD;
// for --live also OTTIS_MONGO_INJECT_PASSWORD, OTTIS_MONGO_LOOP_PASSWORD, OTTIS_BOX_LAN_URL,
// OTTIS_BOX_TAILSCALE_URL, OTTIS_BOX_KEY_FILE (and OTTIS_BOX_ALLOW_PLAIN_HTTP).
// Optional: OTTIS_TEST_TOOLS_PORT (4795), OTTIS_TEST_FAKE_PORT (4796), OTTIS_LOOPRUN_TOOLS_URL,
// OTTIS_LOOPRUN_FAKE_URL.
// The report holds ids, counts, verdicts and failed-check labels; never chat text, tokens or addresses.
// Exit code 0 only when the done-when lines the mode can prove all hold.
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { createToolsClient } from '../harness/loop/tools-client.js';
import { LOOPBACK_IPV4 } from '../http/addresses.js';
import { readEnv } from './lib/env.mjs';
import { createBudget } from './lib/looptest/budget.mjs';
import { createFakeModel } from './lib/looptest/fake-model.mjs';
import { lines, summarize } from './lib/looptest/report.mjs';
import { runAll } from './lib/looptest/runner.mjs';
import { inQuietHours } from './lib/looptest/zone.mjs';
import { SYSTEM } from './lib/looptest/system.mjs';
import { dryWorld, liveWorld } from './lib/looptest/world.mjs';

const ENV = new URL('../.env', import.meta.url);
const TEST_DB = 'ottis_test';
/** The host ports of ottis-test-tools and ottis-test-openwa-fake when .env sets none: docker-compose.yml's defaults. */
export const DEFAULT_TEST_TOOLS_PORT = 4795;
export const DEFAULT_TEST_FAKE_PORT = 4796;

function parseArgs(argv) {
  const o = { mode: null, only: null, out: null, carlosGo: false, anyHour: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.mode = 'dry';
    else if (a === '--live') o.mode = 'live';
    else if (a === '--carlos-go') o.carlosGo = true;
    else if (a === '--any-hour') o.anyHour = true;
    else if (a === '--only') o.only = String(argv[++i] ?? '').split(',').filter(Boolean);
    else if (a === '--out') o.out = argv[++i];
    else throw new Error(`loop-2b: unknown argument ${JSON.stringify(a).slice(0, 40)}`);
  }
  if (!o.mode) throw new Error('loop-2b: usage: node scripts/loop-2b.mjs --dry-run | --live --carlos-go [--only id,id] [--out file.json]');
  if (o.mode === 'live' && !o.carlosGo) throw new Error('loop-2b: --live needs --carlos-go: the live run needs Carlos\'s separate go');
  return o;
}

async function connect(user, password, env) {
  if (!password || password.length < 16) throw new Error(`loop-2b: the password of ${user} is not in .env`);
  const c = new MongoClient(`mongodb://${env.OTTIS_BIND}:${env.OTTIS_MONGO_PORT}/${TEST_DB}?directConnection=true`, { auth: { username: user, password }, authSource: 'admin', appName: `ottis-loop-2b-${user}`, serverSelectionTimeoutMS: 5000 });
  await c.connect();
  // every world re-checks the handle it is given (seed.mjs assertTestDb)
  return { client: c, db: c.db(TEST_DB) };
}

/** Runs the scenarios; returns {report, ok}. Exported for the tests. */
export async function run(opts) {
  const startedAt = new Date().toISOString();
  const env = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_INJECT_PASSWORD', 'OTTIS_MONGO_LOOP_PASSWORD', 'OTTIS_BOX_LAN_URL', 'OTTIS_BOX_TAILSCALE_URL', 'OTTIS_BOX_KEY_FILE', 'OTTIS_BOX_ALLOW_PLAIN_HTTP', 'OTTIS_TEST_TOOLS_PORT', 'OTTIS_TEST_FAKE_PORT']);
  const closers = [];
  const budget = createBudget();
  const log = (entry) => process.stderr.write(`${JSON.stringify(entry)}\n`);
  try {
    const admin = await connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD, env);
    closers.push(() => admin.client.close());
    let world;
    let box;
    let tools;
    let model = null;
    if (opts.mode === 'dry') {
      world = await dryWorld({ adb: admin.db });
      closers.push(() => world.close());
      model = createFakeModel();
      box = budget.wrap(model);
      tools = createToolsClient({ url: world.toolsUrl, token: () => world.loopToken });
    } else {
      const toolsUrl = process.env.OTTIS_LOOPRUN_TOOLS_URL || `http://${LOOPBACK_IPV4}:${env.OTTIS_TEST_TOOLS_PORT || DEFAULT_TEST_TOOLS_PORT}`;
      const fakeUrl = process.env.OTTIS_LOOPRUN_FAKE_URL || `http://${LOOPBACK_IPV4}:${env.OTTIS_TEST_FAKE_PORT || DEFAULT_TEST_FAKE_PORT}`;
      const inject = await connect('ottis_inject', env.OTTIS_MONGO_INJECT_PASSWORD, env);
      closers.push(() => inject.client.close());
      const loopDb = await connect('ottis_loop', env.OTTIS_MONGO_LOOP_PASSWORD, env);
      closers.push(() => loopDb.client.close());
      // the box client reads only the process environment
      for (const k of ['OTTIS_BOX_LAN_URL', 'OTTIS_BOX_TAILSCALE_URL', 'OTTIS_BOX_KEY_FILE', 'OTTIS_BOX_ALLOW_PLAIN_HTTP']) if (env[k] && !process.env[k]) process.env[k] = env[k];
      const { createBoxClient } = await import('../harness/box/index.js');
      const real = createBoxClient({ boxState: loopDb.db.collection('box_state'), raiseAlert: (type, ids) => log({ type: 'alert', alert: type, ids }), holder: 'loop' });
      closers.push(() => real.close());
      world = await liveWorld({ adb: admin.db, injectDb: inject.db, toolsUrl, fakeUrl });
      closers.push(() => world.close());
      if (!opts.anyHour && inQuietHours(Date.now(), world.zone)) throw new Error('loop-2b: outside 09:00 to 21:00 local time, where quiet hours would hold the sends; use --any-hour to run anyway');
      box = budget.wrap(real);
      tools = createToolsClient({ url: toolsUrl, token: () => world.loopToken });
      const d = await tools.definitions();
      if (!d.ok) throw new Error(`loop-2b: the test tools did not answer (${d.reason}); is the stack up?`);
    }
    const run = await runAll({ world, tools, box, system: SYSTEM, log, budget, model, only: opts.only, anyHour: opts.anyHour });
    const report = summarize(run, { budget, mode: opts.mode, startedAt, finishedAt: new Date().toISOString() });
    // a dry run's done-when is about the scripted model
    const ok = report.doneWhen.dailyWork && report.doneWhen.recordComplete && report.doneWhen.budgetHeld;
    return { report, ok };
  } finally {
    for (const close of closers.reverse()) await Promise.resolve(close()).catch(() => undefined);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const { report, ok } = await run(opts);
  for (const l of lines(report)) console.log(l);
  if (opts.out) writeFileSync(resolve(opts.out), `${JSON.stringify(report, null, 2)}\n`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // print our own messages only: a driver error could quote a host
    console.error(err instanceof Error && err.message.startsWith('loop-2b') ? err.message : `loop-2b: failed (${err?.name ?? 'unknown'})`);
    process.exit(2);
  });
}
