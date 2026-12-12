// `seen` (docs/phase-2b.md §4.1, §5.2 step 4): the ids the model was shown under an event, each {id: stanza key, chatId}; at most 200 messages
// and 100 chat refs are kept, and one not kept is not shown (the safe side).
import type { Db } from 'mongodb';
import { CHAT, MSG } from '../defs/index.ts';
import { EVENTS, MAX_SEEN } from './model.ts';
import type { EventDoc, SeenMessage } from './model.ts';

const KEY = new RegExp(MSG);
const CHAT_ID = new RegExp(CHAT);
/** seen.chats holds at most this many. */
export const MAX_SEEN_CHATS = 100;

/** What addSeen leaves in the event's seen set, of what it was given. */
export interface SeenStored {
  messages: SeenMessage[];
  chats: unknown[];
}

const chatKey = (v: unknown): string => JSON.stringify(v) ?? 'null';

/** Adds ids to an event's seen set, once each, in one update. Returns the given items the set holds now; one not returned was not stored, so the model must not be shown it. */
export async function addSeen(db: Db, eventId: string, add: { messages?: readonly SeenMessage[]; chats?: readonly unknown[] }): Promise<SeenStored> {
  const seenKeys = new Set<string>();
  const messages: SeenMessage[] = [];
  for (const m of add.messages ?? []) {
    if (!KEY.test(m.id) || !CHAT_ID.test(m.chatId) || seenKeys.has(`${m.chatId}|${m.id}`)) continue;
    seenKeys.add(`${m.chatId}|${m.id}`);
    messages.push({ id: m.id, chatId: m.chatId });
  }
  const chatKeys = new Set<string>();
  const chats: unknown[] = [];
  for (const c of add.chats ?? []) {
    if (c === undefined || chatKeys.has(chatKey(c))) continue;
    chatKeys.add(chatKey(c));
    chats.push(c);
  }
  if (!messages.length && !chats.length) return { messages: [], chats: [] };
  const newOnes = (field: string, items: unknown[]) => ({
    $filter: { input: { $literal: items }, cond: { $not: [{ $in: ['$$this', { $ifNull: [`$seen.${field}`, []] }] }] } },
  });
  const after = await db.collection<EventDoc>(EVENTS).findOneAndUpdate(
    { _id: eventId },
    [
      {
        $set: {
          'seen.messages': { $slice: [{ $concatArrays: [{ $ifNull: ['$seen.messages', []] }, newOnes('messages', messages)] }, MAX_SEEN] },
          'seen.chats': { $slice: [{ $concatArrays: [{ $ifNull: ['$seen.chats', []] }, newOnes('chats', chats)] }, MAX_SEEN_CHATS] },
        },
      },
    ],
    { returnDocument: 'after', projection: { seen: 1 } },
  );
  if (!after) return { messages: [], chats: [] };
  const heldChats = new Set((after.seen?.chats ?? []).map(chatKey));
  return {
    messages: messages.filter((m) => isSeen(after, m.chatId, m.id)),
    chats: chats.filter((c) => heldChats.has(chatKey(c))),
  };
}

/** True when the model was shown this message (stanza key) of this chat under the event. */
export function isSeen(event: Pick<EventDoc, 'seen'>, chatId: string, key: string): boolean {
  return (event.seen?.messages ?? []).some((m) => m.id === key && m.chatId === chatId);
}
