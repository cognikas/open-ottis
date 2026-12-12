// The loaded policy (docs/phase-2b.md §2): db/load-policy.js at start, then a poll of policy_meta every 10 s, reloading when `n` changes.
// FAIL CLOSED: when a load fails the policy is unavailable; every action returns `unavailable`, reads keep the last good snapshot.
// tools.policy-unavailable is raised once per outage. Never log the load error: its message can quote ids.
// A load is accepted only if the version is unchanged after it.
import type { Db } from 'mongodb';
import { loadPolicy } from 'ottis/db/load-policy';
import { POLICY_META, POLICY_VERSION_ID } from 'ottis/db/collections';
import type { RaiseAlert } from './alerts.ts';

export const POLICY_POLL_MS = 10_000;

/** What db/load-policy.js returns: the versioned ruleset and the directory. */
export type LoadedPolicy = Awaited<ReturnType<typeof loadPolicy>>;

export interface PolicyState {
  /** True only when the last poll read the version and the policy loaded for it. */
  readonly ok: boolean;
  /** The last good snapshot (kept through a failure, for reads), or null before any load. */
  readonly snapshot: LoadedPolicy | null;
  /** policy_meta's `n` for that snapshot (null when there is no version document). */
  readonly version: number | null;
  readonly loadedAt: Date | null;
}

export interface PolicyHolder {
  /** The first load. Never throws: a failure leaves the policy unavailable. */
  start(): Promise<void>;
  /** One poll: reads the version and reloads on a change, or while unavailable. Never throws. */
  poll(): Promise<void>;
  state(): PolicyState;
}

export interface PolicyDeps {
  db: () => Db;
  raise: RaiseAlert;
  load?: (db: Db) => Promise<LoadedPolicy>;
  now?: () => Date;
}

async function readVersion(db: Db): Promise<number | null> {
  const doc = await db.collection<{ _id: string; n?: unknown }>(POLICY_META).findOne({ _id: POLICY_VERSION_ID }, { projection: { n: 1 } });
  if (!doc) return null;
  if (!Number.isSafeInteger(doc.n)) throw new TypeError('policy_meta: n is not an integer');
  return doc.n as number;
}

export function createPolicyHolder({ db, raise, load = loadPolicy, now = () => new Date() }: PolicyDeps): PolicyHolder {
  let state: PolicyState = Object.freeze({ ok: false, snapshot: null, version: null, loadedAt: null });
  let alerted = false;
  let logged = false;
  let busy: Promise<void> | null = null;

  async function fail(code: 'version' | 'load'): Promise<void> {
    state = Object.freeze({ ...state, ok: false });
    if (!logged) {
      logged = true;
      console.error(`ottis-tools: policy unavailable (${code}); actions are refused until it loads`);
    }
    // Marked raised only once it is stored: a lost alert is tried again on the next poll.
    if (!alerted) alerted = await raise('tools.policy-unavailable', { code }).catch(() => false);
  }

  async function refresh(): Promise<void> {
    let n: number | null;
    try {
      n = await readVersion(db());
    } catch {
      return fail('version');
    }
    if (state.ok && state.snapshot && n === state.version) return;
    let snapshot: LoadedPolicy;
    try {
      snapshot = await load(db());
    } catch {
      return fail('load');
    }
    let after: number | null;
    try {
      after = await readVersion(db());
    } catch {
      return fail('version');
    }
    // An apply landed during the load: keep the last good snapshot; the next poll loads again.
    if (after !== n) return;
    state = Object.freeze({ ok: true, snapshot, version: n, loadedAt: now() });
    alerted = false;
    logged = false;
  }

  // One refresh at a time: a slow load is not stacked on by the next tick.
  const poll = (): Promise<void> => (busy ??= refresh().finally(() => (busy = null)));

  return { start: poll, poll, state: () => state };
}
