// The loop process: wires the tools client, the box client and the system prompt around the runner.
// Config comes from the environment; no secret is kept past its use or logged.
//   OTTIS_LOOP_TOOLS_URL       the tools service (required)
//   OTTIS_LOOP_TOKEN_FILE      the loop's token, read on every request
//   OTTIS_LOOP_MONGO_URL       mongodb://host:port/?options, no credentials
//   OTTIS_LOOP_MONGO_PASSWORD_FILE  the ottis_loop password, read once at startup
//   OTTIS_LOOP_DB              ottis (default) or ottis_test
//   OTTIS_SOUL_FILE            optional: the soul text, read once at startup
// The box client reads its own OTTIS_BOX_* variables. The names the system prompt lists come from the view loop_names
// (names.js), read at start and again every NAMES_REFRESH_MS.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import list from '../../db/tools-collections.json' with { type: 'json' };
import { createLoop } from './core.js';
import { createNames, NAMES_REFRESH_MS } from './names.js';
import { createToolsClient } from './tools-client.js';
import { createRunner } from './run.js';
import { buildSystemPrompt } from '../prompts/system.js';

/** The read-only view of the names the system prompt lists (migration 0009). */
export const LOOP_NAMES = list.views.loopNames;

export class LoopConfigError extends Error {}

const MONGO_URL = /^mongodb:\/\/[^@/\s]+\/?(\?[A-Za-z0-9=&_.-]*)?$/;

const readTrim = (file, name) => {
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    throw new LoopConfigError(`${name} cannot be read`);
  }
  if (text === '') throw new LoopConfigError(`${name} is empty`);
  return text;
};

/** The config from env; throws LoopConfigError (naming a variable, never a value). */
export function readConfig(env) {
  const toolsUrl = env.OTTIS_LOOP_TOOLS_URL;
  if (!toolsUrl) throw new LoopConfigError('OTTIS_LOOP_TOOLS_URL must be set');
  const tokenFile = env.OTTIS_LOOP_TOKEN_FILE;
  if (!tokenFile) throw new LoopConfigError('OTTIS_LOOP_TOKEN_FILE must be set');
  const mongoUrl = env.OTTIS_LOOP_MONGO_URL;
  if (!mongoUrl || !MONGO_URL.test(mongoUrl)) throw new LoopConfigError('OTTIS_LOOP_MONGO_URL must be mongodb://host:port/?options, without credentials');
  const passwordFile = env.OTTIS_LOOP_MONGO_PASSWORD_FILE;
  if (!passwordFile) throw new LoopConfigError('OTTIS_LOOP_MONGO_PASSWORD_FILE must be set');
  const db = env.OTTIS_LOOP_DB || 'ottis';
  if (db !== 'ottis' && db !== 'ottis_test') throw new LoopConfigError('OTTIS_LOOP_DB must be ottis or ottis_test');
  return { toolsUrl, tokenFile, mongoUrl, passwordFile, db, soulFile: env.OTTIS_SOUL_FILE || null };
}

/** The soul text from its file, or undefined when none is named. */
export function readSoul(soulFile) {
  return soulFile ? readTrim(soulFile, 'OTTIS_SOUL_FILE') : undefined;
}

/** The system prompt: the soul first, then the rulebook, then the people's names (names only). */
export function systemPrompt(soul, names = []) {
  return buildSystemPrompt({ soul, directory: { persons: names.map((name) => ({ name })) } });
}

/** Runs until the signal or a halt; resolves to the exit code (0 on a signal, 1 on a halt). */
export async function runProcess({ loop, signal, log, timing = {}, sleep }) {
  const result = await createRunner({ loop, signal, log, sleep, ...timing }).run();
  log({ type: 'stopped', halted: result.halted, counters: result.counters });
  return result.halted ? 1 : 0;
}

async function main() {
  const log = (entry) => process.stdout.write(`${JSON.stringify(entry)}\n`);
  const cfg = readConfig(process.env);
  const soul = readSoul(cfg.soulFile);
  const password = readTrim(cfg.passwordFile, 'OTTIS_LOOP_MONGO_PASSWORD_FILE');
  const { MongoClient } = await import('mongodb');
  const mongo = new MongoClient(cfg.mongoUrl, { auth: { username: 'ottis_loop', password }, authSource: 'admin', directConnection: true, serverSelectionTimeoutMS: 10000 });
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => ac.abort());
  let namesTimer = null;
  try {
    await mongo.connect();
    const names = createNames({ collection: mongo.db(cfg.db).collection(LOOP_NAMES), log });
    await names.refresh();
    namesTimer = setInterval(() => void names.refresh(), NAMES_REFRESH_MS);
    namesTimer.unref();
    const { createBoxClient } = await import('../box/index.js');
    const box = createBoxClient({
      boxState: mongo.db(cfg.db).collection('box_state'),
      raiseAlert: (type, ids) => log({ type: 'alert', alert: type, ids }),
      holder: 'loop',
    });
    try {
      const tools = createToolsClient({ url: cfg.toolsUrl, token: () => readTrim(cfg.tokenFile, 'OTTIS_LOOP_TOKEN_FILE') });
      log({ type: 'started', db: cfg.db, soul: cfg.soulFile !== null, names: names.current().length });
      // built per event from the latest names: the same names give the same text, so the cached prefix holds
      const system = () => systemPrompt(soul, names.current());
      return await runProcess({ loop: createLoop({ tools, box, system, log }), signal: ac.signal, log });
    } finally {
      await Promise.resolve(box.close?.()).catch(() => undefined);
    }
  } finally {
    clearInterval(namesTimer);
    await mongo.close().catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.on('unhandledRejection', (err) => {
    process.stderr.write(`loop: failed (${err?.name ?? 'unknown'})\n`);
    process.exit(1);
  });
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof LoopConfigError ? err.message : `loop: failed (${err?.name ?? 'unknown'})`}\n`);
      process.exit(1);
    },
  );
}
