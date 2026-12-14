// A session's inbox (docs/phase-2b.md §6.1, §6.3): ottistools_inbox, read through the session API only, by the token bound to the item's session, for the kinds its scopes allow.
// Items are replies (the owner's answer to a session's question, verbatim) and relays (a relayed message with its chat, sender and saved media). Reads: unread, oldest first, 20 a page, long poll up to 25 s; ack: at most 20 ids, kept 7 days.
// Shown in a closed shape (our ids, names, verbatim text), never a WhatsApp id or a number; an id that is not the caller's is not counted or told apart.
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import { QUESTION_ID, ROUTE_ID } from '../audit.ts';
import { DIRECTORY_CHAT } from '../defs/index.ts';
import { DAY_MS } from '../events/model.ts';
import { safeName, UNKNOWN_CHAT } from '../names.ts';
import { isMediaId } from './media.ts';
import { senderShown } from './sender.ts';

export const INBOX: string = list.tools.inbox;
/** Items per page (6.1). */
export const INBOX_PAGE = 20;
/** The longest wait of a long poll, in seconds (6.1). */
export const MAX_WAIT_S = 25;
/** Inbox reads open at once per token (6.1). */
export const READS_PER_TOKEN = 2;
/** How often a long poll looks again. */
export const INBOX_POLL_MS = 1000;
/** A read item is kept this long after it was read (6.3). */
export const READ_KEEP_MS = 7 * DAY_MS;
/** Ids an ack may carry (6.1). */
export const ACK_MAX = 20;
export const ITEM_ID = '^inbox:[0-9a-f]{32}$';

export type ItemKind = 'reply' | 'relay';

/** The kinds a token's scopes let it read: replies for tools:ask-carlos, relays for tools:relay. */
export function kindsFor(scopes: readonly string[]): ItemKind[] {
  return [...(scopes.includes('tools:ask-carlos') ? (['reply'] as const) : []), ...(scopes.includes('tools:relay') ? (['relay'] as const) : [])];
}

/** An inbox item as the session sees it. */
export interface SessionItem {
  id: string;
  kind: ItemKind;
  at: string;
  from: { kind: string; route_id?: string };
  question_id?: string;
  ref?: string;
  chat?: { id: string | null; name: string };
  sender?: { name: string };
  time: string | null;
  text: string;
  media?: { id: string; kind: 'photo' | 'file'; mime: string; size: number; name: string | null };
  read: boolean;
}

const IS_ITEM_ID = new RegExp(ITEM_ID);
const IS_CHAT = new RegExp(DIRECTORY_CHAT);
const FROM_KINDS = ['carlos-whatsapp', 'carlos-session', 'route', 'ottis'];
const IS_ROUTE_ID = new RegExp(ROUTE_ID);
const IS_QUESTION_ID = new RegExp(QUESTION_ID);
const REF = /^[A-Z]{4}$/;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;
/** A local time as localTime or localTimeDay writes it (tools/events/model.ts): the weekday is optional; the zone's place, or GMT±N for Etc/GMT±N. */
const TIME = /^[0-9]{4}-[0-9]{2}-[0-9]{2}( (?:Mon|Tue|Wed|Thu|Fri|Sat|Sun))? [0-9]{2}:[0-9]{2} ([A-Za-z][A-Za-z _-]{0,40}|GMT[+-][0-9]{1,2})$/;

type Doc = Record<string, unknown>;
const rec = (v: unknown): Doc | null => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : null);

function mediaShown(v: unknown): SessionItem['media'] | undefined {
  const m = rec(v);
  if (!m || !isMediaId(m.id) || typeof m.mime !== 'string' || !MIME.test(m.mime) || !Number.isSafeInteger(m.size)) return undefined;
  return { id: m.id, kind: m.mime.startsWith('image/') ? 'photo' : 'file', mime: m.mime, size: m.size as number, name: safeName(m.name) };
}

/** The stored item in the session's closed shape, or null when it is not one this can show (never a guess). */
export function itemShown(doc: Doc): SessionItem | null {
  const id = doc._id;
  const kind = doc.kind;
  if (typeof id !== 'string' || !IS_ITEM_ID.test(id) || (kind !== 'reply' && kind !== 'relay') || !(doc.at instanceof Date) || typeof doc.text !== 'string') return null;
  const from = rec(doc.from);
  const fromKind = typeof from?.kind === 'string' && FROM_KINDS.includes(from.kind) ? from.kind : null;
  if (!fromKind) return null;
  const item: SessionItem = {
    id,
    kind,
    at: doc.at.toISOString(),
    from: { kind: fromKind, ...(fromKind === 'route' && typeof from?.routeId === 'string' && IS_ROUTE_ID.test(from.routeId) ? { route_id: from.routeId } : {}) },
    time: typeof doc.time === 'string' && TIME.test(doc.time) ? doc.time : null,
    text: doc.text,
    read: doc.readAt instanceof Date,
  };
  if (kind === 'reply') {
    if (typeof doc.questionId === 'string' && IS_QUESTION_ID.test(doc.questionId)) item.question_id = doc.questionId;
    if (typeof doc.ref === 'string' && REF.test(doc.ref)) item.ref = doc.ref;
  } else {
    const chat = rec(doc.chat);
    item.chat = { id: typeof chat?.id === 'string' && IS_CHAT.test(chat.id) ? chat.id : null, name: safeName(chat?.name) ?? UNKNOWN_CHAT };
    item.sender = { name: senderShown(rec(doc.sender)?.name) };
    const media = mediaShown(doc.media);
    if (media) item.media = media;
  }
  return item;
}

/** The query for a session's live items of these kinds. */
const mine = (sessionId: string, kinds: readonly ItemKind[], now: Date): Doc => ({ sessionId, kind: { $in: [...kinds] }, expiresAt: { $gt: now } });
/** What itemShown needs of an item, as a query: anything else is never read, so never fills a page. */
const SHOWABLE: Doc = { _id: { $regex: ITEM_ID }, at: { $type: 'date' }, text: { $type: 'string' }, 'from.kind': { $in: FROM_KINDS } };

/** One page of the session's unread items, oldest first, and whether more wait. */
export async function unreadPage(db: Db, sessionId: string, kinds: readonly ItemKind[], now: Date): Promise<{ items: SessionItem[]; more: boolean }> {
  if (kinds.length === 0) return { items: [], more: false };
  const docs = await db
    .collection<Doc>(INBOX)
    .find({ ...mine(sessionId, kinds, now), ...SHOWABLE, readAt: null }, { projection: { _id: 1, kind: 1, at: 1, from: 1, questionId: 1, ref: 1, chat: 1, sender: 1, time: 1, text: 1, media: 1, readAt: 1 } })
    .sort({ at: 1 })
    .limit(INBOX_PAGE + 1)
    .toArray();
  const items = docs
    .slice(0, INBOX_PAGE)
    .map(itemShown)
    .filter((i): i is SessionItem => i !== null);
  return { items, more: docs.length > INBOX_PAGE };
}

/** Marks the caller's unread items among `ids` read, kept 7 days from now. How many it marked. */
export async function ackItems(db: Db, sessionId: string, kinds: readonly ItemKind[], ids: readonly string[], now: Date): Promise<number> {
  if (kinds.length === 0 || ids.length === 0) return 0;
  const r = await db
    .collection<Doc>(INBOX)
    .updateMany({ ...mine(sessionId, kinds, now), _id: { $in: [...ids] }, readAt: null } as never, { $set: { readAt: now, expiresAt: new Date(now.getTime() + READ_KEEP_MS) } });
  return r.modifiedCount;
}

/** True when an item of the session's (read or not, still kept) references this media. */
export async function mediaInInbox(db: Db, sessionId: string, mediaId: string, now: Date): Promise<boolean> {
  const doc = await db.collection<Doc>(INBOX).findOne({ ...mine(sessionId, ['relay'], now), 'media.id': mediaId }, { projection: { _id: 1 } });
  return doc !== null;
}

/** The open inbox reads per token (at most READS_PER_TOKEN) and their sleeps, which end at their time, when the client goes, or when the service stops. */
export function createReads(max = READS_PER_TOKEN) {
  const open = new Map<string, number>();
  const wakers = new Set<() => void>();
  let stopping = false;
  return {
    /** Takes a slot for this token; false when it already holds `max`. */
    enter(tokenId: string): boolean {
      const n = open.get(tokenId) ?? 0;
      if (n >= max) return false;
      open.set(tokenId, n + 1);
      return true;
    },
    leave(tokenId: string): void {
      const n = (open.get(tokenId) ?? 0) - 1;
      if (n > 0) open.set(tokenId, n);
      else open.delete(tokenId);
    },
    /** Reads open now (all tokens). */
    count(): number {
      return [...open.values()].reduce((a, b) => a + b, 0);
    },
    get stopping(): boolean {
      return stopping;
    },
    /** Sleeps up to `ms`; ends early when the signal aborts or the service stops. */
    sleep(ms: number, signal: AbortSignal): Promise<void> {
      if (stopping || signal.aborted || ms <= 0) return Promise.resolve();
      return new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          wakers.delete(done);
          signal.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        timer.unref();
        wakers.add(done);
        signal.addEventListener('abort', done, { once: true });
      });
    },
    /** Ends every sleep now, and every later one at once (the service is stopping). */
    stop(): void {
      stopping = true;
      for (const w of [...wakers]) w();
    },
  };
}

export type Reads = ReturnType<typeof createReads>;
