// The listener process (docs/phase-3.md §5): live OpenWA frames (transport.js) through the gate (listener.js)
// into events, as ottis_listen. Config comes from the environment; secrets come from files and are never logged.
//   OTTIS_LISTEN_OPENWA_URL           OpenWA, http(s)://host[:port], no credentials, path or query (required)
//   OTTIS_LISTEN_OPENWA_SESSION       the OpenWA session (default ottis)
//   OTTIS_LISTEN_OPENWA_KEY_FILE      OpenWA's API key, read on every connect
//   OTTIS_LISTEN_MONGO_URL            mongodb://host:port/?options, no credentials; only the options in MONGO_OPTIONS
//   OTTIS_LISTEN_MONGO_PASSWORD_FILE  the ottis_listen password, read once at startup
//   OTTIS_LISTEN_DB                   ottis (default) or ottis_test; ottis_listen has no grant on ottis before P4c
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EVENTS } from '../../tools/events/model.ts';
import { API_KEY, OPENWA_SESSION, OPENWA_URL } from '../../tools/openwa/types.ts';
import { createListener } from './listener.js';
import { createReads } from './reads.js';
import { createFrameSource } from './transport.js';

export class ListenConfigError extends Error {}

export const USERNAME = 'ottis_listen';
// the URL's options the listener accepts: none that changes authentication or TLS checks
const MONGO_OPTIONS = new Set(['directConnection', 'replicaSet', 'appName', 'connectTimeoutMS', 'serverSelectionTimeoutMS', 'socketTimeoutMS']);
const MONGO_HOSTS = /^[A-Za-z0-9.,:-]{1,255}$/;
const MONGO_VALUE = /^[A-Za-z0-9_.-]{1,100}$/;

/** mongodb://host:port[,host:port]/?option=value&..., without credentials, a path or an option outside MONGO_OPTIONS. */
export function plainMongoUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('mongodb://')) return false;
  const rest = url.slice('mongodb://'.length);
  const q = rest.indexOf('?');
  const hosts = q === -1 ? rest : rest.slice(0, q);
  if (!MONGO_HOSTS.test(hosts.endsWith('/') ? hosts.slice(0, -1) : hosts)) return false;
  const query = q === -1 ? '' : rest.slice(q + 1);
  return query === '' || query.split('&').every((pair) => {
    const i = pair.indexOf('=');
    return i > 0 && MONGO_OPTIONS.has(pair.slice(0, i)) && MONGO_VALUE.test(pair.slice(i + 1));
  });
}

const readTrim = (file, name) => {
  let text;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    throw new ListenConfigError(`${name} cannot be read`);
  }
  if (text === '') throw new ListenConfigError(`${name} is empty`);
  return text;
};

/** The config from env; throws ListenConfigError (naming a variable, never a value). */
export function readConfig(env) {
  let openwaUrl = null;
  try {
    if (env.OTTIS_LISTEN_OPENWA_URL && OPENWA_URL.test(env.OTTIS_LISTEN_OPENWA_URL)) openwaUrl = new URL(env.OTTIS_LISTEN_OPENWA_URL).origin;
  } catch {
    // an impossible port: refused below
  }
  if (!openwaUrl) throw new ListenConfigError('OTTIS_LISTEN_OPENWA_URL must be http(s)://host[:port], without credentials, path or query');
  const session = env.OTTIS_LISTEN_OPENWA_SESSION || 'ottis';
  if (!OPENWA_SESSION.test(session)) throw new ListenConfigError('OTTIS_LISTEN_OPENWA_SESSION must be 1 to 64 letters, digits, - or _');
  const keyFile = env.OTTIS_LISTEN_OPENWA_KEY_FILE;
  if (!keyFile) throw new ListenConfigError('OTTIS_LISTEN_OPENWA_KEY_FILE must be set');
  const mongoUrl = env.OTTIS_LISTEN_MONGO_URL;
  if (!plainMongoUrl(mongoUrl)) throw new ListenConfigError(`OTTIS_LISTEN_MONGO_URL must be mongodb://host:port/?options, without credentials; options: ${[...MONGO_OPTIONS].join(', ')}`);
  const passwordFile = env.OTTIS_LISTEN_MONGO_PASSWORD_FILE;
  if (!passwordFile) throw new ListenConfigError('OTTIS_LISTEN_MONGO_PASSWORD_FILE must be set');
  const db = env.OTTIS_LISTEN_DB || 'ottis';
  if (db !== 'ottis' && db !== 'ottis_test') throw new ListenConfigError('OTTIS_LISTEN_DB must be ottis or ottis_test');
  return { openwaUrl, session, keyFile, mongoUrl, passwordFile, db };
}

/** OpenWA's key from its file, checked. */
export function readKey(file) {
  const key = readTrim(file, 'OTTIS_LISTEN_OPENWA_KEY_FILE');
  if (!API_KEY.test(key)) throw new ListenConfigError('OTTIS_LISTEN_OPENWA_KEY_FILE does not hold an API key');
  return key;
}

/** The listener on a database and its frames; resolves to the exit code: 0 when the frames ended on the stop signal, else 1. */
export async function runListener({ db, frames, signal, log, now = () => new Date(), refreshMs }) {
  const reads = createReads({ db, now, log, refreshMs });
  const events = db.collection(EVENTS);
  const listener = createListener({
    frames,
    log,
    now,
    loadPolicy: reads.loadPolicy,
    sentKeys: reads.sentKeys,
    state: reads.state,
    insert: async (doc) => {
      await events.insertOne(doc);
      reads.remember(doc);
    },
  });
  const counters = await listener.run();
  const bySignal = signal?.aborted === true;
  log({ ev: 'listener-stopped', bySignal, counters });
  return bySignal ? 0 : 1;
}

async function connectMongo({ url, username, password, db }) {
  const { MongoClient } = await import('mongodb');
  const client = new MongoClient(url, { auth: { username, password }, authSource: 'admin', appName: 'ottis-listen', directConnection: true, serverSelectionTimeoutMS: 10000 });
  await client.connect();
  return { db: client.db(db), close: () => client.close() };
}

const writeLine = (line) => process.stdout.write(`${JSON.stringify(line)}\n`);

/**
 * The process: config, the database, the OpenWA socket, the listener. Resolves to the exit code.
 * @param deps {{env?, signal?: AbortSignal, log?, now?, io?, refreshMs?, transport?: object,
 *   connect?: ({url, username, password, db}) => Promise<{db, close: () => unknown}>}}  io, connect and transport (timings): for tests
 */
export async function main({ env = process.env, signal, log = writeLine, now, io, refreshMs, transport = {}, connect = connectMongo } = {}) {
  const cfg = readConfig(env);
  // checked once here; read again on every connect
  readKey(cfg.keyFile);
  const password = readTrim(cfg.passwordFile, 'OTTIS_LISTEN_MONGO_PASSWORD_FILE');
  const mongo = await connect({ url: cfg.mongoUrl, username: USERNAME, password, db: cfg.db });
  try {
    const frames = createFrameSource({
      ...transport,
      url: cfg.openwaUrl,
      sessionId: cfg.session,
      apiKey: () => readKey(cfg.keyFile),
      signal,
      log,
      ...(io ? { io } : {}),
      ...(now ? { now } : {}),
    });
    log({ ev: 'started', db: cfg.db });
    return await runListener({ db: mongo.db, frames, signal, log, now, refreshMs });
  } finally {
    await Promise.resolve(mongo.close()).catch(() => undefined);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const ev of ['unhandledRejection', 'uncaughtException']) {
    process.on(ev, (err) => {
      process.stderr.write(`listen: failed (${err?.name ?? 'unknown'})\n`);
      process.exit(1);
    });
  }
  const ac = new AbortController();
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => ac.abort());
  main({ signal: ac.signal }).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err instanceof ListenConfigError ? err.message : `listen: failed (${err?.name ?? 'unknown'})`}\n`);
      process.exit(1);
    },
  );
}
