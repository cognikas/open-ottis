// The listener's reads (docs/phase-3.md §5, §6), within its grants (infra/mongo/init.js, ottisListen): the policy,
// cached; which of a message's keys Ottis sent; the follow-up window. Ottis's sends and the earlier events come from the
// read-only views listen_sent_actions and listen_events; the follow-up is the tools' own rule, run on the views.
// Never the Stop switch: paused is always false.
import { loadPolicy as loadFromDb } from '../../db/load-policy.js';
import { LISTEN_EVENTS, LISTEN_SENT_ACTIONS } from '../../tools/events/model.ts';
import { isFollowUp as followUpRule } from '../../tools/events/view.ts';

/** How long a loaded policy is used before it is read again; also the wait after a failed read. */
export const POLICY_REFRESH_MS = 30_000;
/** A policy that keeps failing to reload is logged as stale once every this many tries. */
export const STALE_EVERY = 10;
const VIEWS = Object.freeze({ actions: LISTEN_SENT_ACTIONS, events: LISTEN_EVENTS });

// an error's name, logged only as a plain word
const nameOf = (err) => (typeof err?.name === 'string' && /^[A-Za-z_-]{1,40}$/.test(err.name) ? err.name : 'other');

/** No policy has loaded yet, and the last try was less than a refresh ago. */
export class PolicyUnavailableError extends Error {
  name = 'PolicyUnavailableError';
}

/**
 * @param deps {{db, now?: () => Date, log?: (line: object) => void, refreshMs?: number, load?: (db) => Promise<{ruleset, directory}>}}
 * @returns {{loadPolicy, sentKeys, isFollowUp, state}}
 */
export function createReads({ db, now = () => new Date(), log = () => {}, refreshMs = POLICY_REFRESH_MS, load = loadFromDb }) {
  let current = null;
  let goodAt = 0;
  let triedAt = -Infinity;
  let failures = 0;
  const say = (line) => {
    try { log(line); } catch { /* a broken log never stops the reads */ }
  };

  /** The policy, read again after refreshMs; a failed read keeps the last good one, or throws while there is none. */
  async function loadPolicy() {
    const t = now().getTime();
    if (t - triedAt < refreshMs) {
      if (current) return current;
      throw new PolicyUnavailableError('no policy yet');
    }
    triedAt = t;
    try {
      current = await load(db);
      goodAt = t;
      if (failures) say({ ev: 'policy-reloaded' });
      failures = 0;
    } catch (err) {
      failures += 1;
      // the load error's message can quote ids: the name only
      if (failures === 1) say({ ev: current ? 'policy-reload-failed' : 'policy-load-failed', name: nameOf(err) });
      if (!current) throw err;
      if (failures % STALE_EVERY === 0) say({ ev: 'policy-stale', ageSec: Math.floor((t - goodAt) / 1000) });
    }
    return current;
  }

  /** Which of `keys` Ottis sent in this chat. A chat outside the directory is never woken, so it has none. */
  async function sentKeys(chatWaId, keys = []) {
    const wanted = [...new Set(keys.filter((k) => typeof k === 'string' && k !== ''))];
    if (!wanted.length) return [];
    const chat = (await loadPolicy()).directory.chatByWaId(chatWaId);
    if (!chat) return [];
    const rows = await db.collection(LISTEN_SENT_ACTIONS).find({ chatId: chat._id, sentKeys: { $in: wanted } }, { projection: { _id: 0, sentKeys: 1 } }).toArray();
    const sent = new Set(rows.flatMap((r) => (Array.isArray(r.sentKeys) ? r.sentKeys : [])));
    return wanted.filter((k) => sent.has(k));
  }

  /**
   * A follow-up, from the message's time `at`: tools/events/view.ts isFollowUp over the views. The message has no event
   * yet, so there is none to leave out (an empty id).
   */
  async function isFollowUp(chatWaId, sender, at) {
    const { directory } = await loadPolicy();
    const chat = directory.chatByWaId(chatWaId);
    if (!chat || !(at instanceof Date)) return false;
    return followUpRule(db, { _id: '', at }, chat._id, sender, directory.settings?.followUpWindowSec, VIEWS);
  }

  /** The gate's other inputs: the follow-up; never paused (while stopped, events queue); no rate limit. */
  async function state(chatWaId, sender, at) {
    return { isFollowUp: await isFollowUp(chatWaId, sender, at), paused: false, rateLimited: null };
  }

  return { loadPolicy, sentKeys, isFollowUp, state };
}
