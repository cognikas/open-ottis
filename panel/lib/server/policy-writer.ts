// The policy writer's connection (docs/phase-2.md §7): a second Mongo user, ottis_policy (never
// remove), opened only by the apply of an approved proposal (after its TOTP code), closed right after; nothing else holds it.
// Without its password the panel still runs and an approved proposal waits, unapplied.
import { createHmac } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { auth } from './auth-next.ts';
import { MIN_PASSWORD_LENGTH, processSources } from './config.ts';
import type { ConfigSources } from './config.ts';
import { config } from './db.ts';
import { tokenStanding } from './token-service.ts';
import type { ApplyDeps } from './proposals.ts';

export const POLICY_USER = 'ottis_policy';

export class PolicyWriterUnavailable extends Error {
  constructor() {
    super('policy writer unavailable');
    this.name = 'PolicyWriterUnavailable';
  }
}

/** The policy writer's password, or null when it is missing or too short (never printed). */
export function policyWriterPassword(src: ConfigSources = processSources()): string | null {
  const password = src.secret('mongo_policy_password') ?? src.dotenv(['OTTIS_MONGO_POLICY_PASSWORD'])?.OTTIS_MONGO_POLICY_PASSWORD ?? '';
  return password.length >= MIN_PASSWORD_LENGTH ? password : null;
}

/** Opens a connection as ottis_policy, runs fn, closes it. PolicyWriterUnavailable when it cannot connect. */
export async function withPolicyWriter<T>(fn: (client: MongoClient) => Promise<T>): Promise<T> {
  const password = policyWriterPassword();
  if (!password) throw new PolicyWriterUnavailable();
  const client = new MongoClient(config().mongo.url, {
    auth: { username: POLICY_USER, password },
    authSource: 'admin',
    appName: 'ottis-panel-apply',
    serverSelectionTimeoutMS: 3000,
    connectTimeoutMS: 3000,
    socketTimeoutMS: 30_000,
    maxPoolSize: 2,
    retryWrites: true,
  });
  try {
    await client.connect();
  } catch {
    await client.close().catch(() => undefined);
    throw new PolicyWriterUnavailable();
  }
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** The key of the proposals' base digests (policy/proposals.js, docDigest), derived from the auth secret. */
export function proposalDigestKey(authSecret: string = config().authSecret): Buffer {
  return createHmac('sha256', authSecret).update('ottis.panel.proposal-base').digest();
}

/** What the apply needs in the running panel. */
export function applyDeps(): ApplyDeps {
  return { digestKey: proposalDigestKey(), dbName: config().mongo.dbName, policyWriter: withPolicyWriter, tokenStanding: (tokenId) => tokenStanding(auth(), tokenId) };
}
