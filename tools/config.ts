// The tools service's configuration (docs/phase-2b.md §2): missing or unsafe config means no start.
// Secrets come from Docker secret files (/run/secrets/<name>) or, outside Docker, the repo's .env; read when needed,
// never kept in the config object, never logged. No URL ever comes from data (docs/phase-2b.md §2).
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ANY_IPV4, LOOPBACK_IPV4, LOOPBACK_IPV6 } from 'ottis/http/addresses';
import { parseEnv } from 'ottis/scripts/lib/env';
import { hostAllowlist } from './http.ts';
import type { OpenWaConfig } from './openwa/index.ts';
import { API_KEY, OPENWA_SESSION, OPENWA_URL } from './openwa/types.ts';

export interface ToolsConfig {
  port: number;
  /** The address the process listens on: loopback, or 0.0.0.0 inside the container only. */
  listen: string;
  hosts: readonly string[];
  mongo: { url: string; dbName: 'ottis' | 'ottis_test'; username: 'ottis_tools' };
  /** OTTIS_OPENWA_MODE (fake by default), the URL for that mode, the OpenWA session. */
  openwa: OpenWaConfig;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface ConfigSources {
  env: Record<string, string | undefined>;
  /** A Docker secret's content (one trailing newline stripped), or null when there is none. Read on every call. */
  secret: (name: string) => string | null;
  /** The listed keys from .env, or null when there is no .env. */
  dotenv: (keys: readonly string[]) => Record<string, string | undefined> | null;
}

export const MIN_PASSWORD_LENGTH = 16;
/** Host runs: loopback only (the default). */
const HOST_LISTEN: readonly string[] = [LOOPBACK_IPV4, LOOPBACK_IPV6];
/** OTTIS_TOOLS_LISTEN, set by the image: also every interface, inside the container. */
const CONTAINER_LISTEN: readonly string[] = [...HOST_LISTEN, ANY_IPV4];

function openWaUrl(name: string, raw: string): string {
  try {
    if (OPENWA_URL.test(raw)) return new URL(raw).origin;
  } catch {
    // an impossible port: refused below
  }
  throw new ConfigError(`${name} must be http(s)://host[:port], without credentials, path or query`);
}

/** The OpenWA mode (docs/phase-2b.md §11, docs/phase-3.md §4): fake (default), or shadow or live (each needs OTTIS_OPENWA_URL and the ottis database). */
function openWaConfig(src: ConfigSources, dotenv: Record<string, string | undefined> | null, dbName: 'ottis' | 'ottis_test'): OpenWaConfig {
  const mode = src.env.OTTIS_OPENWA_MODE || dotenv?.OTTIS_OPENWA_MODE || 'fake';
  if (mode !== 'fake' && mode !== 'shadow' && mode !== 'live') throw new ConfigError('OTTIS_OPENWA_MODE must be fake, shadow or live');
  const session = src.env.OTTIS_OPENWA_SESSION || dotenv?.OTTIS_OPENWA_SESSION || 'ottis';
  if (!OPENWA_SESSION.test(session)) throw new ConfigError('OTTIS_OPENWA_SESSION must be 1 to 64 letters, digits, - or _');
  if (mode === 'shadow' || mode === 'live') {
    if (dbName !== 'ottis') throw new ConfigError(`OTTIS_OPENWA_MODE=${mode} runs only on the ottis database, never ottis_test`);
    if (!src.env.OTTIS_OPENWA_URL) throw new ConfigError(`OTTIS_OPENWA_URL must be set in ${mode} mode`);
    return Object.freeze({ mode, url: openWaUrl('OTTIS_OPENWA_URL', src.env.OTTIS_OPENWA_URL), session });
  }
  // From the process env only, never .env.
  const fakeUrl = src.env.OTTIS_OPENWA_FAKE_URL;
  return Object.freeze({ mode, url: fakeUrl ? openWaUrl('OTTIS_OPENWA_FAKE_URL', fakeUrl) : null, session });
}

export function loadToolsConfig(src: ConfigSources): ToolsConfig {
  const dotenv = src.dotenv(['OTTIS_TOOLS_PORT', 'OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_OPENWA_MODE', 'OTTIS_OPENWA_SESSION']);

  const portRaw = src.env.OTTIS_TOOLS_PORT ?? dotenv?.OTTIS_TOOLS_PORT;
  if (!portRaw || !/^[0-9]{4,5}$/.test(portRaw) || Number(portRaw) < 1024 || Number(portRaw) > 65535) {
    throw new ConfigError('OTTIS_TOOLS_PORT must be set (1024 to 65535)');
  }
  const port = Number(portRaw);

  let listen: string;
  if (src.env.OTTIS_TOOLS_LISTEN !== undefined) {
    listen = src.env.OTTIS_TOOLS_LISTEN;
    if (!CONTAINER_LISTEN.includes(listen)) throw new ConfigError(`OTTIS_TOOLS_LISTEN must be ${LOOPBACK_IPV4}, ${LOOPBACK_IPV6} or ${ANY_IPV4} (inside the container)`);
  } else {
    listen = src.env.OTTIS_TOOLS_BIND || LOOPBACK_IPV4;
    if (!HOST_LISTEN.includes(listen)) throw new ConfigError('OTTIS_TOOLS_BIND must be a loopback address for a run outside Docker');
  }

  let url = src.env.OTTIS_TOOLS_MONGO_URL;
  if (!url) {
    if (!dotenv?.OTTIS_BIND || !dotenv.OTTIS_MONGO_PORT) throw new ConfigError('OTTIS_TOOLS_MONGO_URL, or OTTIS_BIND and OTTIS_MONGO_PORT in .env, must be set');
    url = `mongodb://${dotenv.OTTIS_BIND}:${dotenv.OTTIS_MONGO_PORT}/?directConnection=true`;
  }
  if (!/^mongodb:\/\/[^@/\s]+\/?(\?[A-Za-z0-9=&_.-]*)?$/.test(url)) {
    throw new ConfigError('the Mongo URL must be mongodb://host:port/?options, without credentials');
  }

  const dbName = src.env.OTTIS_TOOLS_DB ?? 'ottis';
  if (dbName !== 'ottis' && dbName !== 'ottis_test') throw new ConfigError('OTTIS_TOOLS_DB must be ottis or ottis_test');

  const openwa = openWaConfig(src, dotenv, dbName);

  return Object.freeze({ port, listen, hosts: hostAllowlist(port), mongo: Object.freeze({ url, dbName, username: 'ottis_tools' as const }), openwa });
}

/** The Mongo password of ottis_tools, read now (secret mongo_tools_password, or .env outside Docker). */
export function mongoPassword(src: ConfigSources): string {
  const password = src.secret('mongo_tools_password') ?? src.dotenv(['OTTIS_MONGO_TOOLS_PASSWORD'])?.OTTIS_MONGO_TOOLS_PASSWORD ?? '';
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ConfigError(`the Mongo password of ottis_tools (secret mongo_tools_password) must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  return password;
}

export const MIN_AUDIT_KEY_LENGTH = 32;

/** The audit's input-hash key, read now (secret tools_audit_key, or OTTIS_TOOLS_AUDIT_KEY in .env): at least 32 characters; checked at start. */
export function auditKey(src: ConfigSources): string {
  const key = src.secret('tools_audit_key') ?? src.dotenv(['OTTIS_TOOLS_AUDIT_KEY'])?.OTTIS_TOOLS_AUDIT_KEY ?? '';
  if (key.length < MIN_AUDIT_KEY_LENGTH) {
    throw new ConfigError(`the audit key (secret tools_audit_key) must be at least ${MIN_AUDIT_KEY_LENGTH} characters`);
  }
  return key;
}

/** OpenWA's API key, read now (secret openwa_api_key, or OTTIS_OPENWA_API_KEY in .env): shadow and live modes only. */
export function openWaApiKey(src: ConfigSources): string {
  const key = src.secret('openwa_api_key') ?? src.dotenv(['OTTIS_OPENWA_API_KEY'])?.OTTIS_OPENWA_API_KEY ?? '';
  if (!API_KEY.test(key)) throw new ConfigError('the OpenWA API key (secret openwa_api_key) must be 16 to 512 printable characters, without spaces');
  return key;
}

const SECRETS_DIR = '/run/secrets';
const SECRET_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The real sources: Docker secret files, then the repo's .env (absent in the image). */
export function processSources(env: Record<string, string | undefined> = process.env): ConfigSources {
  const DOTENV = env.OTTIS_TOOLS_DOTENV ?? fileURLToPath(new URL('../.env', import.meta.url));
  return {
    env: {
      OTTIS_TOOLS_PORT: env.OTTIS_TOOLS_PORT,
      OTTIS_TOOLS_BIND: env.OTTIS_TOOLS_BIND,
      OTTIS_TOOLS_LISTEN: env.OTTIS_TOOLS_LISTEN,
      OTTIS_TOOLS_MONGO_URL: env.OTTIS_TOOLS_MONGO_URL,
      OTTIS_TOOLS_DB: env.OTTIS_TOOLS_DB,
      OTTIS_OPENWA_MODE: env.OTTIS_OPENWA_MODE,
      OTTIS_OPENWA_URL: env.OTTIS_OPENWA_URL,
      OTTIS_OPENWA_FAKE_URL: env.OTTIS_OPENWA_FAKE_URL,
      OTTIS_OPENWA_SESSION: env.OTTIS_OPENWA_SESSION,
    },
    secret(name) {
      if (!SECRET_NAME.test(name)) return null;
      const file = `${SECRETS_DIR}/${name}`;
      if (!existsSync(file)) return null;
      const raw = readFileSync(file, 'utf8');
      return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    },
    dotenv(keys) {
      if (!existsSync(DOTENV)) return null;
      const all = parseEnv(readFileSync(DOTENV, 'utf8'));
      return Object.fromEntries(keys.map((k) => [k, all[k]]));
    },
  };
}
