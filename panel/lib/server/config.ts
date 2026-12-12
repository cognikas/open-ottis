// The panel's configuration (docs/phase-1-g.md §9): missing config means no start. Secrets from
// /run/secrets/<name>, else the repo's .env (needed keys only). Values are never printed.
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'ottis/scripts/lib/env';
import { hostAllowlist, originAllowlist, PANEL_HOST } from './http-guard.ts';

export interface PanelConfig {
  port: number;
  dev: boolean;
  hosts: readonly string[];
  origins: readonly string[];
  baseURL: string;
  mongo: { url: string; dbName: 'ottis' | 'ottis_test'; username: 'ottis_panel'; password: string };
  authSecret: string;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export interface ConfigSources {
  env: Record<string, string | undefined>;
  /** A Docker secret's content (one trailing newline stripped), or null when there is none. */
  secret: (name: string) => string | null;
  /** The listed keys from .env, or null when there is no .env. */
  dotenv: (keys: readonly string[]) => Record<string, string | undefined> | null;
}

export const MIN_AUTH_SECRET_BYTES = 64;
export const MIN_PASSWORD_LENGTH = 16;

/** The decoded length of a base64 secret, or 0 when it is not plain base64. */
export function base64Bytes(value: string): number {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) return 0;
  return Buffer.from(value, 'base64').length;
}

export function loadConfig(src: ConfigSources): PanelConfig {
  const telemetry = src.env.BETTER_AUTH_TELEMETRY;
  if (telemetry !== undefined && !['0', 'false', ''].includes(telemetry)) {
    throw new ConfigError('BETTER_AUTH_TELEMETRY must be unset or 0: the panel makes no outbound requests');
  }
  const dotenv = src.dotenv(['OTTIS_PANEL_PORT', 'OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_PANEL_PASSWORD', 'OTTIS_PANEL_AUTH_SECRET']);

  const portRaw = src.env.OTTIS_PANEL_PORT ?? dotenv?.OTTIS_PANEL_PORT;
  if (!portRaw || !/^[0-9]{4,5}$/.test(portRaw) || Number(portRaw) < 1024 || Number(portRaw) > 65535) {
    throw new ConfigError('OTTIS_PANEL_PORT must be set (1024 to 65535)');
  }
  const port = Number(portRaw);

  let url = src.env.OTTIS_PANEL_MONGO_URL;
  if (!url) {
    if (!dotenv?.OTTIS_BIND || !dotenv.OTTIS_MONGO_PORT) {
      throw new ConfigError('OTTIS_PANEL_MONGO_URL, or OTTIS_BIND and OTTIS_MONGO_PORT in .env, must be set');
    }
    url = `mongodb://${dotenv.OTTIS_BIND}:${dotenv.OTTIS_MONGO_PORT}/?directConnection=true`;
  }
  if (!/^mongodb:\/\/[^@/\s]+\/?(\?[A-Za-z0-9=&_.-]*)?$/.test(url)) {
    throw new ConfigError('the Mongo URL must be mongodb://host:port/?options, without credentials');
  }

  const dbName = src.env.OTTIS_PANEL_DB ?? 'ottis';
  if (dbName !== 'ottis' && dbName !== 'ottis_test') throw new ConfigError('OTTIS_PANEL_DB must be ottis or ottis_test');

  const password = src.secret('mongo_panel_password') ?? dotenv?.OTTIS_MONGO_PANEL_PASSWORD ?? '';
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new ConfigError(`the Mongo password of ottis_panel (secret mongo_panel_password) must be at least ${MIN_PASSWORD_LENGTH} characters`);
  }

  const authSecret = src.secret('panel_auth_secret') ?? dotenv?.OTTIS_PANEL_AUTH_SECRET ?? '';
  if (base64Bytes(authSecret) < MIN_AUTH_SECRET_BYTES) {
    throw new ConfigError(`the auth secret (secret panel_auth_secret) must be base64 of at least ${MIN_AUTH_SECRET_BYTES} random bytes`);
  }

  const hosts = hostAllowlist(port);
  return Object.freeze({
    port,
    dev: src.env.NODE_ENV !== 'production',
    hosts,
    origins: originAllowlist(port),
    baseURL: `http://${PANEL_HOST}:${port}`,
    mongo: Object.freeze({ url, dbName, username: 'ottis_panel' as const, password }),
    authSecret,
  });
}

const SECRETS_DIR = '/run/secrets';

/** The repo's .env: server.ts sets OTTIS_PANEL_DOTENV from its own location; else beside the panel. */
function dotenvPath(env: Record<string, string | undefined>): string {
  return env.OTTIS_PANEL_DOTENV ?? path.resolve(process.cwd(), '..', '.env');
}

/** The real sources: Docker secret files, then the repo's .env (absent in the image). */
export function processSources(env: Record<string, string | undefined> = process.env): ConfigSources {
  const DOTENV = dotenvPath(env);
  return {
    env: {
      NODE_ENV: env.NODE_ENV,
      OTTIS_PANEL_PORT: env.OTTIS_PANEL_PORT,
      OTTIS_PANEL_MONGO_URL: env.OTTIS_PANEL_MONGO_URL,
      OTTIS_PANEL_DB: env.OTTIS_PANEL_DB,
      BETTER_AUTH_TELEMETRY: env.BETTER_AUTH_TELEMETRY,
    },
    secret(name) {
      const file = `${SECRETS_DIR}/${name}`;
      // Run-time paths, never traced into the build output (the ignore comments say so).
      if (!existsSync(/*turbopackIgnore: true*/ file)) return null;
      const raw = readFileSync(/*turbopackIgnore: true*/ file, 'utf8');
      return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
    },
    dotenv(keys) {
      if (!existsSync(/*turbopackIgnore: true*/ DOTENV)) return null;
      const all = parseEnv(readFileSync(/*turbopackIgnore: true*/ DOTENV, 'utf8'));
      return Object.fromEntries(keys.map((k) => [k, all[k]]));
    },
  };
}
