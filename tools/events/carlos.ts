// The owner user (docs/phase-2b.md §7): the one superadmin marked ottisCarlos, active and not banned; zero or several marked
// users means none and no talk line acts (fail closed). A carlos-session event stands only while its talk line's author is still that user.
import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { ownerActive } from 'ottis/auth/tokens';
import { TALK, USERS } from './model.ts';
import type { EventDoc } from './model.ts';

type Doc = Record<string, unknown>;

/** The ids a document may be stored under: an ObjectId, or its hex string. */
export function idForms(v: unknown): unknown[] {
  if (v instanceof ObjectId) return [v, v.toHexString()];
  if (typeof v === 'string' && /^[0-9a-f]{24}$/.test(v)) return [new ObjectId(v), v];
  if (typeof v === 'string' && v.length > 0 && v.length <= 100) return [v];
  return [];
}

const idString = (v: unknown): string => (v instanceof ObjectId ? v.toHexString() : String(v));

/** The owner user's id (as a string), or null when there is not exactly one usable marked user. */
export async function carlosUserId(db: Db, now: Date): Promise<string | null> {
  const marked = await db
    .collection<Doc>(USERS)
    .find({ ottisCarlos: true }, { projection: { _id: 1, role: 1, banned: 1, banExpires: 1, twoFactorEnabled: 1 } })
    .limit(2)
    .toArray();
  if (marked.length !== 1) return null;
  const u = marked[0] as Doc;
  const owner = { id: idString(u._id), role: u.role, banned: u.banned, banExpires: u.banExpires, twoFactorEnabled: u.twoFactorEnabled };
  if (u.role !== 'superadmin' || u.banned === true || !ownerActive(owner, now.getTime())) return null;
  return owner.id;
}

export interface TalkLine {
  id: string;
  userId: string;
  text: string;
  at: Date;
}

/** A talk line as the tools read it, or null when it is missing or not a well-formed line. */
export function asTalkLine(doc: Doc | null): TalkLine | null {
  if (!doc) return null;
  const { userId, text, at } = doc;
  if (typeof userId !== 'string' || userId.length === 0 || typeof text !== 'string' || text.trim() === '' || text.length > 4000) return null;
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return null;
  return { id: idString(doc._id), userId, text, at };
}

export async function readTalkLine(db: Db, talkId: unknown): Promise<TalkLine | null> {
  const ids = idForms(talkId);
  if (!ids.length) return null;
  return asTalkLine(await db.collection<Doc>(TALK).findOne({ _id: { $in: ids } } as never, { projection: { _id: 1, userId: 1, text: 1, at: 1 } }));
}

/** The line behind a carlos-session event, if the event stands (line exists, same author, author is the owner user now); else null. */
export async function carlosLineOf(db: Db, event: Pick<EventDoc, 'dedupeKey' | 'raw'>, now: Date): Promise<TalkLine | null> {
  const { talkId, userId } = event.raw;
  if (typeof talkId !== 'string' || typeof userId !== 'string' || event.dedupeKey !== `talk:${talkId}`) return null;
  const line = await readTalkLine(db, talkId);
  if (!line || line.id !== talkId || line.userId !== userId) return null;
  return (await carlosUserId(db, now)) === line.userId ? line : null;
}
