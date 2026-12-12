// The ids a handler gets from the model, resolved (docs/phase-2b.md §5.1, §5.2 step 4). Pure: no OpenWA call,
// no database. A CHAT input is chat:<slug> (must exist in the live directory) or ref:<12> (a handle list_chats
// gave out under this very event); anything else is `unknown-chat` and names nothing.
import { CHAT_REF, DIRECTORY_CHAT } from '../defs/index.ts';
import { toolError } from '../errors.ts';
import type { ToolResult } from '../errors.ts';
import type { ChatDoc, Directory, KnownEvent, PersonDoc } from '../events/model.ts';
import { asWaRaw } from '../events/raw.ts';
import { isSeen } from '../events/seen.ts';
import { CHAT_ID } from '../openwa/types.ts';

const IS_REF = new RegExp(CHAT_REF);
const IS_DIRECTORY_CHAT = new RegExp(DIRECTORY_CHAT);

/** An item of seen.chats: a ref list_chats gave out, and the WhatsApp chat it stands for. */
export interface SeenChat {
  ref: string;
  waId: string;
}

/** A resolved chat. `waId` is for OpenWA only, never shown to the model. */
export type ResolvedChat = { waId: string; chat: ChatDoc; ref: string | null } | { waId: string; chat: null; ref: string };

export type ChatResolution = { ok: true; target: ResolvedChat } | { ok: false; result: ToolResult };

const isWaChat = (v: unknown): v is string => typeof v === 'string' && CHAT_ID.test(v);

/** A directory chat's WhatsApp chat: the first of its waIds that is one. */
const waIdOf = (chat: ChatDoc): string | null => (chat.waIds ?? []).find(isWaChat) ?? null;

/** The refs list_chats gave out under this event; items of any other shape are ignored. */
export function seenChats(event: KnownEvent): SeenChat[] {
  const out: SeenChat[] = [];
  for (const item of event.doc.seen?.chats ?? []) {
    const c = item !== null && typeof item === 'object' ? (item as Partial<SeenChat>) : null;
    if (c && typeof c.ref === 'string' && IS_REF.test(c.ref) && isWaChat(c.waId)) out.push({ ref: c.ref, waId: c.waId });
  }
  return out;
}

/** The event's own chat, on the live directory, or null. */
export function eventChat(event: { doc: Pick<KnownEvent['doc'], 'kind' | 'chatId' | 'raw'> }, dir: Directory): ResolvedChat | null {
  const id = event.doc.chatId;
  const chat = typeof id === 'string' ? dir.chat(id) : null;
  if (!chat) return null;
  const raw = event.doc.kind === 'wa-message' ? asWaRaw(event.doc.raw) : null;
  const waId = raw && isWaChat(raw.chat) && (chat.waIds ?? []).includes(raw.chat) ? raw.chat : waIdOf(chat);
  return waId ? { waId, chat, ref: null } : null;
}

/** A CHAT input (chat:… or ref:…) resolved under this event, or the `unknown-chat` refusal. */
export function resolveChat(input: unknown, event: KnownEvent, dir: Directory): ChatResolution {
  if (typeof input === 'string' && IS_DIRECTORY_CHAT.test(input)) {
    const own = input === event.doc.chatId ? eventChat(event, dir) : null;
    if (own) return { ok: true, target: own };
    const chat = dir.chat(input);
    const waId = chat ? waIdOf(chat) : null;
    if (chat && waId) return { ok: true, target: { waId, chat, ref: null } };
  } else if (typeof input === 'string' && IS_REF.test(input)) {
    const seen = seenChats(event).find((c) => c.ref === input);
    if (seen) {
      const chat = dir.chatByWaId(seen.waId);
      return { ok: true, target: chat ? { waId: seen.waId, chat, ref: seen.ref } : { waId: seen.waId, chat: null, ref: seen.ref } };
    }
  }
  return { ok: false, result: toolError('unknown-chat') };
}

/** True when the target is the event's own chat. */
export const isOwnChat = (event: KnownEvent, target: ResolvedChat): boolean => target.chat !== null && target.chat._id === event.doc.chatId;

/** The chat id seen keys this target's messages by: its directory id, else its ref. */
export const seenChatId = (target: ResolvedChat): string => (target.chat !== null ? target.chat._id : target.ref);

/** True when the model was shown this message (stanza key) of this chat under the event. */
export const isSeenIn = (event: KnownEvent, target: ResolvedChat, key: string): boolean => isSeen(event.doc, seenChatId(target), key);

/** True when the chat is an excluded person's (any excluded person wins; WhatsApp ids match exactly). */
export function isExcludedChat(dir: Directory, target: Pick<ResolvedChat, 'waId' | 'chat'>): boolean {
  const chat = target.chat as (ChatDoc & { personId?: unknown }) | null;
  const persons: (PersonDoc | null)[] = [dir.personByWaId(target.waId)];
  if (chat) persons.push(dir.person(chat.personId), ...(chat.waIds ?? []).map((w) => dir.personByWaId(w)));
  return persons.some((p) => p?.excluded === true);
}
