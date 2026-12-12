// The talk page, the carlos-session channel (docs/phase-2b.md §7): lines go to ottistools_talk as
// {at, userId, text}, time and author from the server, never the client; the panel never writes the
// tools' fields (eventId, kind, skipped).
import type { Db } from 'mongodb';
import { ObjectId } from 'mongodb';
import { hasHiddenCharacters } from 'ottis/policy/proposals';
import { audit } from './audit.ts';
import { TOOLS_COLLECTIONS } from './collections.ts';

/** The userId of the lines the tools write (tools/events/model.ts, TOOLS_TALK_AUTHOR). */
export const TOOLS_TALK_AUTHOR = 'ottis';
/** The talk validator's cap on a line (migration 0007). */
export const MAX_TALK_TEXT = 4000;
/** The tools' talk poll reads lines this recent (tools/events/model.ts, MAX_AGE_MS). */
export const TALK_PICKUP_MS = 24 * 60 * 60 * 1000;

/**
 * A line as typed: LF breaks, trimmed; null when empty, too long, or holding a hidden character
 * (the tools' input rule, policy/proposals.js hasHiddenCharacters).
 */
export function cleanTalkText(raw: string): string | null {
  const t = raw.replace(/\r\n?/g, '\n').trim();
  if (t === '' || t.length > MAX_TALK_TEXT || hasHiddenCharacters(t)) return null;
  return t;
}

/** Writes one line by this user (the caller has checked the owner user and the step-up). Returns its id. */
export async function postTalkLine(db: Db, who: { userId: string; role: string }, text: string, at: Date = new Date()): Promise<string> {
  const r = await db.collection(TOOLS_COLLECTIONS.talk).insertOne({ at, userId: who.userId, text });
  await audit(db, { type: 'talk.send', outcome: 'ok', actor: who, target: { kind: 'talk', id: String(r.insertedId) }, meta: { length: text.length } });
  return String(r.insertedId);
}

export interface TalkLineView {
  id: string;
  at: string | null;
  /** you: the owner user's line; ottis: the tools' own; other: another panel user's (never used). */
  author: 'you' | 'ottis' | 'other';
  /** The tools' kind for their own lines: reply, tell-in-session, notice. */
  kind: string | null;
  text: string;
  /** For a line of yours: waiting, taken, not used (and why), or never picked up. */
  state: 'waiting' | 'taken' | 'not-used' | 'not-picked-up' | null;
  why: string | null;
}

type Doc = Record<string, unknown>;
const SLUG = /^[a-z]+(-[a-z]+)*$/;

export function talkLineView(doc: Doc, carlosId: string | null, now: Date = new Date()): TalkLineView {
  const author = doc.userId === TOOLS_TALK_AUTHOR ? 'ottis' : carlosId !== null && doc.userId === carlosId ? 'you' : 'other';
  const skipped = typeof doc.skipped === 'string' && SLUG.test(doc.skipped) ? doc.skipped : null;
  const stale = !(doc.at instanceof Date) || now.getTime() - doc.at.getTime() >= TALK_PICKUP_MS;
  const state = author === 'ottis' ? null : typeof doc.eventId === 'string' ? 'taken' : doc.skipped !== undefined ? 'not-used' : stale ? 'not-picked-up' : 'waiting';
  const raw = typeof doc.text === 'string' ? doc.text : '';
  return {
    id: doc._id instanceof ObjectId ? doc._id.toHexString() : String(doc._id),
    at: doc.at instanceof Date && !Number.isNaN(doc.at.getTime()) ? doc.at.toISOString() : null,
    author,
    kind: author === 'ottis' && typeof doc.kind === 'string' && SLUG.test(doc.kind) ? doc.kind : null,
    text: raw.length > MAX_TALK_TEXT ? `${raw.slice(0, MAX_TALK_TEXT)} […cut]` : raw,
    state,
    why: state === 'not-used' ? (skipped ?? 'unknown') : null,
  };
}

/** The last `limit` lines, oldest first. */
export async function talkThread(db: Db, carlosId: string | null, now: Date = new Date(), limit = 100): Promise<TalkLineView[]> {
  const docs = await db.collection<Doc>(TOOLS_COLLECTIONS.talk).find({}).sort({ at: -1 }).limit(limit).toArray();
  return docs.reverse().map((d) => talkLineView(d, carlosId, now));
}
