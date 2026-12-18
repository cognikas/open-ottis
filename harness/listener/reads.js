// The listener's reads (docs/phase-3.md §5), within its grants (infra/mongo/init.js, ottisListen): the policy,
// cached; which of a message's keys Ottis sent; the follow-up window. Never the Stop switch: paused is always false.
import { loadPolicy as loadFromDb } from '../../db/load-policy.js';
import { ACTIONS, MAX_AGE_MS } from '../../tools/events/model.ts';

/** How long a loaded policy is used before it is read again; also the wait after a failed read. */
export const POLICY_REFRESH_MS = 30_000;
/** A policy that keeps failing to reload is logged as stale once every this many tries. */
export const STALE_EVERY = 10;
/** The latest sends in the window that a follow-up looks through (as tools/events/view.ts). */
export const FOLLOW_UP_ACTIONS = 20;
/** Inserted events kept for the follow-up, at most. */
export const MAX_REMEMBERED = 10_000;

// an error's name, logged only as a plain word
const nameOf = (err) => (typeof err?.name === 'string' && /^[A-Za-z_-]{1,40}$/.test(err.name) ? err.name : 'other');

/** No policy has loaded yet, and the last try was less than a refresh ago. */
export class PolicyUnavailableError extends Error {
  name = 'PolicyUnavailableError';
}

/**
 * @param deps {{db, now?: () => Date, log?: (line: object) => void, refreshMs?: number, load?: (db) => Promise<{ruleset, directory}>}}
 * @returns {{loadPolicy, sentKeys, state, remember, remembered: () => number}}
 */
export function createReads({ db, now = () => new Date(), log = () => {}, refreshMs = POLICY_REFRESH_MS, load = loadFromDb }) {
  let current = null;
  let goodAt = 0;
  let triedAt = -Infinity;
  let failures = 0;
  // the events this process inserted, for the follow-up: by chat, id -> {sender, at}; and all ids, oldest first
  const byChat = new Map();
  const order = new Map();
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
    const rows = await db.collection(ACTIONS).find({ chatId: chat._id, sentKeys: { $in: wanted } }, { projection: { _id: 0, sentKeys: 1 } }).toArray();
    const sent = new Set(rows.flatMap((r) => (Array.isArray(r.sentKeys) ? r.sentKeys : [])));
    return wanted.filter((k) => sent.has(k));
  }

  /**
   * A follow-up (tools/events/view.ts isFollowUp), from the message's time `at`: Ottis sent in this chat within the
   * window before it, under an earlier event of this sender. The listener cannot read events: it knows the ones it inserted.
   */
  async function isFollowUp(chatWaId, sender, at) {
    const { directory } = await loadPolicy();
    const windowSec = directory.settings?.followUpWindowSec;
    const chat = directory.chatByWaId(chatWaId);
    if (!chat || !(at instanceof Date) || !Number.isSafeInteger(windowSec) || windowSec <= 0) return false;
    const mine = new Set();
    for (const [id, e] of byChat.get(chat._id) ?? []) {
      if (e.sender === sender && e.at <= at.getTime() && e.at >= at.getTime() - MAX_AGE_MS) mine.add(id);
    }
    if (!mine.size) return false;
    const sent = await db
      .collection(ACTIONS)
      .find({ status: 'sent', chatId: chat._id, sentAt: { $gte: new Date(at.getTime() - windowSec * 1000), $lte: at } }, { projection: { _id: 0, eventId: 1 } })
      .sort({ sentAt: -1 })
      .limit(FOLLOW_UP_ACTIONS)
      .toArray();
    return sent.some((a) => mine.has(a.eventId));
  }

  /** The gate's other inputs: the follow-up; never paused (while stopped, events queue); no rate limit. */
  async function state(chatWaId, sender, at) {
    return { isFollowUp: await isFollowUp(chatWaId, sender, at), paused: false, rateLimited: null };
  }

  function forget(id) {
    const chat = order.get(id)?.chat;
    order.delete(id);
    const list = byChat.get(chat);
    list?.delete(id);
    if (list?.size === 0) byChat.delete(chat);
  }

  /** Called after an event is inserted: kept for 24 h (the age an event can be acted on), at most MAX_REMEMBERED. */
  function remember(doc) {
    const chat = current?.directory.chatByWaId(doc?.raw?.chat);
    if (!chat || typeof doc._id !== 'string' || !(doc.at instanceof Date)) return;
    const at = doc.at.getTime();
    if (!byChat.has(chat._id)) byChat.set(chat._id, new Map());
    byChat.get(chat._id).set(doc._id, { sender: doc.raw.sender, at });
    order.set(doc._id, { chat: chat._id, at });
    const oldest = now().getTime() - MAX_AGE_MS;
    for (const [id, e] of order) {
      if (order.size <= MAX_REMEMBERED && e.at >= oldest) break;
      forget(id);
    }
  }

  return { loadPolicy, sentKeys, state, remember, remembered: () => order.size };
}
