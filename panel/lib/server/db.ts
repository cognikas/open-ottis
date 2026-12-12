// The panel's one MongoClient, as ottis_panel, shared by the custom server and the Next bundle.
// Fail closed (A10): when the database does not answer, callers get DbUnavailable, never stale or
// partial data.
import { createHmac } from 'node:crypto';
import { MongoClient } from 'mongodb';
import type { Db } from 'mongodb';
import { loadConfig, processSources } from './config.ts';
import { setIdMaskKey } from './mask.ts';
import type { PanelConfig } from './config.ts';

export class DbUnavailable extends Error {
  constructor() {
    super('database unavailable');
    this.name = 'DbUnavailable';
  }
}

interface Shared {
  config?: PanelConfig;
  client?: MongoClient;
}

const KEY = Symbol.for('ottis.panel.shared');
const shared: Shared = ((globalThis as Record<symbol, unknown>)[KEY] ??= {}) as Shared;

/** The configuration, loaded once per process (throws ConfigError when anything is missing). */
export function config(): PanelConfig {
  if (!shared.config) {
    shared.config = loadConfig(processSources());
    // Masked ids keep the same tag across restarts (mask.ts, maskId).
    setIdMaskKey(createHmac('sha256', shared.config.authSecret).update('ottis.panel.id-mask').digest());
  }
  return shared.config;
}

export function createClient(cfg: Pick<PanelConfig, 'mongo'>, opts: { serverSelectionTimeoutMS?: number } = {}): MongoClient {
  return new MongoClient(cfg.mongo.url, {
    auth: { username: cfg.mongo.username, password: cfg.mongo.password },
    authSource: 'admin',
    appName: 'ottis-panel',
    serverSelectionTimeoutMS: opts.serverSelectionTimeoutMS ?? 3000,
    connectTimeoutMS: 3000,
    socketTimeoutMS: 15000,
    maxPoolSize: 20,
    retryWrites: true,
  });
}

/** The shared client (created and connected on first use). */
export function client(): MongoClient {
  shared.client ??= createClient(config());
  return shared.client;
}

/** The panel's database ('ottis', or 'ottis_test' for tests). */
export function db(): Db {
  return client().db(config().mongo.dbName);
}

/** Resolves when the database answers a ping; DbUnavailable otherwise (never the driver's error). */
export async function pingOrUnavailable(d: Db): Promise<Db> {
  try {
    const r = await d.command({ ping: 1 });
    if (r.ok !== 1) throw new Error('ping');
  } catch {
    throw new DbUnavailable();
  }
  return d;
}

/** The database after a successful ping, or DbUnavailable. */
export async function liveDb(): Promise<Db> {
  return pingOrUnavailable(db());
}

/** Wraps a database read: any driver error becomes DbUnavailable (no partial results). */
export async function guarded<T>(fn: (d: Db) => Promise<T>): Promise<T> {
  const d = await liveDb();
  try {
    return await fn(d);
  } catch (err) {
    if (err instanceof Error && /^Mongo/.test(err.name)) throw new DbUnavailable();
    throw err;
  }
}

export async function closeClient(): Promise<void> {
  const c = shared.client;
  shared.client = undefined;
  await c?.close();
}
