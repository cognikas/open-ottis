// A session's request as an event (docs/phase-2b.md §4.1, §4.3, §6.1): each POST that may act gets one fresh session-request event, born `handled` (nothing wakes the loop),
// with a view naming the session and no text of its own, sealed with both seals; dedupe key req:<token id>:<16 random hex>.
// Per-session limits over sliding windows (ask-carlos 10 an hour and 30 a day, counting code-built questions about its posts; posts 20 an hour); a refusal says when the window opens. Count and request run under an in-process per-session lock (one tools process).
import { randomBytes } from 'node:crypto';
import type { Db } from 'mongodb';
import type { ToolsCaller } from '../tokens.ts';
import { eventActor, storedActor } from '../events/actor.ts';
import type { Actor } from '../events/actor.ts';
import { ACTIONS, EVENTS, expiresAtFor, newEventId, QUESTIONS, TEST_DB, timeZoneOf, localTimeDay, ZERO_COUNTERS } from '../events/model.ts';
import type { Directory, EventDoc, EventView, KnownEvent } from '../events/model.ts';
import { insertSeal, intakeSeal } from '../events/seal.ts';
import { isView } from '../events/view.ts';
import { safeName } from '../names.ts';
import type { SendSession } from '../handlers/facts.ts';

export type SessionRequest = 'ask-carlos' | 'post' | 'post-file';

/** ask-carlos: per session (6.1). */
export const ASKS_PER_HOUR = 10;
export const ASKS_PER_DAY = 30;
/** post and post-file together: per session (6.1). */
export const POSTS_PER_HOUR = 20;
/** The toolUseId of a post's action row (one per session-request event): never a model's tool_use id. */
export const POST_ROW = 'session-post';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** What the event's view says the request was (shown to the owner as the message below a code-built question). */
const DESCRIBE: Readonly<Record<SessionRequest, string | null>> = Object.freeze({
  'ask-carlos': null,
  post: '[a request to post the message above]',
  'post-file': '[a request to post the file above]',
});

export class RequestRefused extends Error {
  readonly code: 'actor' | 'view';
  constructor(code: 'actor' | 'view') {
    super(`session request refused (${code})`);
    this.name = 'RequestRefused';
    this.code = code;
  }
}

/** Inserts the request's event, handled and sealed. Throws RequestRefused when the session does not resolve to itself as an internal session (nothing written), or what the database threw. */
export async function sessionRequestEvent(
  db: Db,
  key: Buffer,
  r: { caller: ToolsCaller; session: SendSession; request: SessionRequest; directory: Directory; now: Date },
): Promise<KnownEvent> {
  const raw = { sessionId: r.session._id, tokenId: r.caller.id, request: r.request };
  const dedupeKey = `req:${r.caller.id}:${randomBytes(8).toString('hex')}`;
  const a = await eventActor({ kind: 'session-request', source: 'tools', raw, dedupeKey }, { db, directory: r.directory, now: r.now, testDb: db.databaseName === TEST_DB });
  if (!a.ok || a.actor.trust !== 'internal-session' || a.actor.kind !== 'session' || a.actor.id !== r.session._id) throw new RequestRefused('actor');
  const tz = timeZoneOf(r.directory);
  const text = DESCRIBE[r.request];
  let lastErr: unknown;
  for (let i = 0; i < 3; i++) {
    const id = newEventId(r.now, tz);
    const view: EventView = {
      event_id: id,
      kind: 'session-request',
      time_local: localTimeDay(r.now, tz),
      chat: null,
      sender: { name: safeName(r.session.name), in_contacts: false, from_carlos: false },
      addressed: false,
      mentions_carlos: false,
      forwarded: false,
      message: text ? { id: null, text, quoted: null, media: null } : null,
      answers_question: null,
    };
    if (!isView(view)) throw new RequestRefused('view');
    const doc = {
      _id: id,
      kind: 'session-request' as const,
      source: 'tools' as const,
      at: r.now,
      expiresAt: expiresAtFor(r.now, r.directory),
      dedupeKey,
      raw,
      status: 'handled' as const,
      chatId: null,
      actor: storedActor(a.actor),
      addressed: false,
      view,
      seen: { messages: [], chats: [] },
      counters: { ...ZERO_COUNTERS },
      intakeAt: r.now,
      doneAt: r.now,
    };
    try {
      await db.collection<EventDoc>(EVENTS).insertOne({ ...doc, seal: { insert: insertSeal(key, doc), intake: intakeSeal(key, doc) } } as EventDoc);
    } catch (err) {
      // Another event drew the same random id: draw again (the dedupe key is ours alone).
      if ((err as { code?: unknown }).code !== 11000) throw err;
      lastErr = err;
      continue;
    }
    const known = { _id: id, kind: doc.kind, source: doc.source, dedupeKey, at: doc.at, raw, chatId: null, actor: doc.actor, addressed: false, view, links: {}, seen: doc.seen, counters: doc.counters, status: doc.status, lease: null };
    return { id, doc: known, actor: a.actor as Actor, claim: null };
  }
  throw lastErr;
}

/** Sets what came of a request on its event (outcome is not sealed). Never throws. */
export async function settleRequest(db: Db, eventId: string, outcome: { kind: 'acted' | 'asked' | 'held' | 'failed'; code?: string }): Promise<void> {
  const code = outcome.code && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(outcome.code) ? outcome.code.slice(0, 60) : undefined;
  await db
    .collection<EventDoc>(EVENTS)
    .updateOne({ _id: eventId, kind: 'session-request', status: 'handled' }, { $set: { outcome: { kind: outcome.kind, ...(code ? { code } : {}) } } })
    .catch(() => undefined);
}

/** When each of the session's questions of the last day that count was asked (its own and those about its posts), oldest first. */
async function askTimes(db: Db, sessionId: string, now: Date, except?: string): Promise<number[]> {
  const rows = await db
    .collection<{ at: Date }>(QUESTIONS)
    .find({ sessionId, at: { $gt: new Date(now.getTime() - DAY_MS) }, status: { $nin: ['failed', 'refused'] }, ...(except ? { _id: { $ne: except } } : {}) } as never, { projection: { at: 1 } })
    .toArray();
  return rows.map((q) => (q.at instanceof Date ? q.at.getTime() : now.getTime())).sort((a, b) => a - b);
}

/** The session's questions in the last hour and day that count toward its limits (`except`: one not to count). */
export async function askCounts(db: Db, sessionId: string, now: Date, except?: string): Promise<{ hour: number; day: number }> {
  const times = await askTimes(db, sessionId, now, except);
  const hourAgo = now.getTime() - HOUR_MS;
  return { hour: times.filter((t) => t > hourAgo).length, day: times.length };
}

/** For askQuestion's `over`: true when the stored question `id` makes one more than the session may ask. */
export async function overAskLimits(db: Db, sessionId: string, id: string, now: Date): Promise<boolean> {
  const c = await askCounts(db, sessionId, now, id);
  return c.hour + 1 > ASKS_PER_HOUR || c.day + 1 > ASKS_PER_DAY;
}

/** Seconds until the session may ask again (at least 1): when the oldest counted question leaves the window that is full. */
export async function askRetryAfter(db: Db, sessionId: string, now: Date): Promise<number> {
  const times = await askTimes(db, sessionId, now);
  const t = now.getTime();
  const hour = times.filter((x) => x > t - HOUR_MS);
  let opens = t;
  if (hour.length >= ASKS_PER_HOUR) opens = Math.max(opens, (hour[hour.length - ASKS_PER_HOUR] as number) + HOUR_MS);
  if (times.length >= ASKS_PER_DAY) opens = Math.max(opens, (times[times.length - ASKS_PER_DAY] as number) + DAY_MS);
  return Math.max(1, Math.ceil((opens - t) / 1000));
}

const recentPosts = (sessionId: string, now: Date) => ({ toolUseId: POST_ROW, sessionId, at: { $gt: new Date(now.getTime() - HOUR_MS) } });

/** The session's posts in the last hour (the partial index of migration 0008: sessionId, toolUseId, at). */
export async function postCount(db: Db, sessionId: string, now: Date): Promise<number> {
  return db.collection(ACTIONS).countDocuments(recentPosts(sessionId, now));
}

/** Seconds until the session may post again (at least 1): when the oldest counted post leaves the hour. */
export async function postRetryAfter(db: Db, sessionId: string, now: Date): Promise<number> {
  const rows = await db.collection<{ at: Date }>(ACTIONS).find(recentPosts(sessionId, now) as never, { projection: { at: 1 } }).toArray();
  const times = rows.map((r) => (r.at instanceof Date ? r.at.getTime() : now.getTime())).sort((a, b) => a - b);
  const t = now.getTime();
  const opens = times.length >= POSTS_PER_HOUR ? (times[times.length - POSTS_PER_HOUR] as number) + HOUR_MS : t;
  return Math.max(1, Math.ceil((opens - t) / 1000));
}

/** One request at a time per key (a session), in process only (one tools process). */
export function sessionLock() {
  const tails = new Map<string, Promise<void>>();
  return async function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const before = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    const tail = before.then(() => mine);
    tails.set(key, tail);
    await before;
    try {
      return await fn();
    } finally {
      release();
      if (tails.get(key) === tail) tails.delete(key);
    }
  };
}
