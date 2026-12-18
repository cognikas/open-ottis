// Duplicates and send rates (docs/phase-2b.md §5.6), counted from ottistools_actions. The action records its
// limit key, text hash and limitAt first (status `checking`), then counts the others, so concurrent calls see
// each other: the earlier duplicate wins, and two at a rate limit are both refused (the safe side).
//   duplicate: same text hash to the same recipient within 30 minutes; per recipient: 6 in 10 minutes;
//   hourly: 40 of the model's WhatsApp messages (confirmations and notices do not count).
// The limit key is the recipient's id (limitKeyOf).
import type { Db, ObjectId } from 'mongodb';
import type { ClaimKey } from '../events/claims.ts';
import { ACTIONS } from '../events/model.ts';
import { sha256 } from './content.ts';

export const DUPLICATE_MS = 30 * 60 * 1000;
export const TARGET_WINDOW_MS = 10 * 60 * 1000;
export const TARGET_MAX = 6;
export const GLOBAL_WINDOW_MS = 60 * 60 * 1000;
export const GLOBAL_MAX = 40;

/** Statuses of actions that never sent anything: they count for nothing. */
const NEVER_SENT = ['claimed', 'done', 'refused', 'failed'];
/** Statuses that count toward a rate (drafted: shadow mode counts as live would). */
export const RATE_STATUSES = ['checking', 'sending', 'sent', 'unknown', 'drafted', 'posted', 'delivered'];

/** The action being checked: its _id and the time it was put to the limits. */
export interface Me {
  _id: ObjectId;
  limitAt: Date;
}

interface Row {
  _id: ObjectId;
  limitAt?: Date;
  status?: string;
  messageCount?: number;
}

/** A chat's limit key: its directory id, else its WhatsApp id's hash (never the id itself). */
export const limitKeyOf = (chat: { chat: { _id: string } | null; waId: string }): string => (chat.chat ? chat.chat._id : `wa:${sha256(chat.waId).slice(0, 32)}`);

const earlier = (a: Row, b: Me): boolean => {
  const at = a.limitAt instanceof Date ? a.limitAt.getTime() : 0;
  return at < b.limitAt.getTime() || (at === b.limitAt.getTime() && a._id.toHexString() < b._id.toHexString());
};

/** The action's own _id, once it holds its limit fields. */
export async function findMe(db: Db, key: ClaimKey): Promise<Me> {
  const me = await db.collection<Row & Record<string, unknown>>(ACTIONS).findOne({ eventId: key.eventId, toolUseId: key.toolUseId }, { projection: { _id: 1, limitAt: 1 } });
  if (!me || !(me.limitAt instanceof Date)) throw new TypeError('limits: the action is missing its limit fields');
  return { _id: me._id, limitAt: me.limitAt };
}

/** Duplicates and the per-recipient rate: why it may not go, or null. */
export async function checkRecipient(db: Db, me: Me, target: { chatId: string; textHash: string }, now: Date): Promise<'duplicate' | 'rate-limited' | null> {
  const actions = db.collection<Row & Record<string, unknown>>(ACTIONS);
  const since = (ms: number) => new Date(now.getTime() - ms);
  const same = await actions
    .find({ chatId: target.chatId, textHash: target.textHash, limitAt: { $gte: since(DUPLICATE_MS) }, status: { $nin: NEVER_SENT }, _id: { $ne: me._id } }, { projection: { _id: 1, limitAt: 1, status: 1 } })
    .toArray();
  if (same.some((o) => o.status !== 'checking' || earlier(o, me))) return 'duplicate';
  const others = await actions.countDocuments({ chatId: target.chatId, limitAt: { $gte: since(TARGET_WINDOW_MS) }, status: { $in: RATE_STATUSES }, _id: { $ne: me._id } });
  return others + 1 > TARGET_MAX ? 'rate-limited' : null;
}

/** The hourly cap, once the action holds its own messageCount: true when it would go over. */
export async function overHourly(db: Db, me: Me, count: number, now: Date): Promise<boolean> {
  const rows = await db
    .collection<Row & Record<string, unknown>>(ACTIONS)
    .find({ channel: 'whatsapp', limitAt: { $gte: new Date(now.getTime() - GLOBAL_WINDOW_MS) }, status: { $in: RATE_STATUSES }, _id: { $ne: me._id } }, { projection: { status: 1, messageCount: 1 } })
    .toArray();
  const others = rows.reduce((n, r) => n + (typeof r.messageCount === 'number' ? r.messageCount : r.status === 'checking' ? 0 : 1), 0);
  return others + count > GLOBAL_MAX;
}
