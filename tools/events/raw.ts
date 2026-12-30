// The raw of a WhatsApp event (docs/phase-2b.md §4.1), read back by intake, which takes the chat and the actor from it alone. Media data never lands here, only the caption.
// Dedupe key: wa:<chat>:<message key>, the stanza key (messageKey in rules/gate.js).
import { messageKey } from 'ottis/rules';
import { toolsAjv } from '../defs/validate.ts';

export const MAX_TEXT = 65536;
const MAX_ID = 300;
const MAX_MENTIONS = 50;

export interface WaQuoted {
  id: string;
  body: string;
  author: string | null;
}

export interface WaRaw {
  id: string;
  chat: string;
  sender: string;
  fromMe: boolean;
  type: string;
  body: string;
  timestamp: number | null;
  quoted: WaQuoted | null;
  mentions: string[];
  isForwarded: boolean;
}

/** The stanza key of a message id, in the shape the tools accept (5.1's MSG), or null. */
export function stanzaKey(id: unknown): string | null {
  const k = messageKey(id);
  return k !== null && /^[0-9A-F]{12,40}$/.test(k) ? k : null;
}

const idOf = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= MAX_ID ? v : null);

/** True for the types whose body is text: a text, or an image's caption (rules/gate.js). */
export const textual = (type: string): boolean => type === 'chat' || type === 'text' || type === 'image';

/** The raw of an OpenWA message payload, read as rules/gate.js wakeRequest reads it; null without a usable id, chat or sender. Any truthy isForwarded counts as forwarded. */
export function waRawFromMessage(msg: unknown): WaRaw | null {
  if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) return null;
  const m = msg as Record<string, unknown>;
  const fromMe = m.fromMe === true;
  const chat = idOf(m.chatId) ?? idOf(fromMe ? m.to : m.from);
  const sender = idOf(m.author) ?? idOf(m.from);
  const id = idOf(m.id);
  if (!chat || !sender || !id || !stanzaKey(id)) return null;
  const type = (typeof m.type === 'string' ? m.type.toLowerCase() : '').slice(0, 40) || 'unknown';
  const body = textual(type) && typeof m.body === 'string' ? m.body.slice(0, MAX_TEXT) : '';
  const q = m.quotedMessage;
  let quoted: WaQuoted | null = null;
  if (q !== null && typeof q === 'object' && !Array.isArray(q)) {
    const qm = q as Record<string, unknown>;
    const qid = idOf(qm.id);
    if (qid && stanzaKey(qid)) {
      const qtype = typeof qm.type === 'string' ? qm.type.toLowerCase() : 'chat';
      quoted = { id: qid, body: textual(qtype) && typeof qm.body === 'string' ? qm.body.slice(0, MAX_TEXT) : '', author: idOf(qm.author) ?? idOf(qm.from) };
    }
  }
  const mentionList = Array.isArray(m.mentionedJidList) ? m.mentionedJidList : m.mentionedIds;
  const mentions = Array.isArray(mentionList) ? mentionList.filter((x): x is string => idOf(x) !== null).slice(0, MAX_MENTIONS) : [];
  // whole seconds: a millisecond value (as OpenWA sends) is divided down; zero, negative or not finite is null
  const ts = typeof m.timestamp === 'number' && Number.isFinite(m.timestamp) && m.timestamp > 0 ? Math.floor(m.timestamp > 1e11 ? m.timestamp / 1000 : m.timestamp) : null;
  return { id, chat, sender, fromMe, type, body, timestamp: ts, quoted, mentions, isForwarded: !!m.isForwarded };
}

/** Back to the payload shape wakeRequest reads, so intake asks the same builder the gate asked. */
export function messageFromWaRaw(raw: WaRaw): Record<string, unknown> {
  return {
    id: raw.id,
    chatId: raw.chat,
    from: raw.sender,
    author: raw.sender,
    fromMe: raw.fromMe,
    type: raw.type,
    body: raw.body,
    ...(raw.timestamp !== null ? { timestamp: raw.timestamp } : {}),
    ...(raw.quoted ? { quotedMessage: { id: raw.quoted.id } } : {}),
    mentionedJidList: raw.mentions,
    isForwarded: raw.isForwarded,
  };
}

/** wa:<chat>:<message key>. `chat` is the chat's directory id (what the injector writes) or its WhatsApp id. */
export function waDedupeKey(chat: string, raw: Pick<WaRaw, 'id'>): string {
  return `wa:${chat}:${stanzaKey(raw.id) ?? ''}`;
}

const ajv = toolsAjv();
const idString = { type: 'string', minLength: 1, maxLength: MAX_ID };
const checkWaRaw = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['id', 'chat', 'sender', 'fromMe', 'type', 'body', 'timestamp', 'quoted', 'mentions', 'isForwarded'],
  properties: {
    id: idString,
    chat: idString,
    sender: idString,
    fromMe: { type: 'boolean' },
    type: { type: 'string', minLength: 1, maxLength: 40 },
    body: { type: 'string', maxLength: MAX_TEXT },
    timestamp: { anyOf: [{ type: 'null' }, { type: 'number' }] },
    quoted: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'body', 'author'],
          properties: { id: idString, body: { type: 'string', maxLength: MAX_TEXT }, author: { anyOf: [{ type: 'null' }, idString] } },
        },
      ],
    },
    mentions: { type: 'array', maxItems: MAX_MENTIONS, items: idString },
    isForwarded: { type: 'boolean' },
  },
});

/** The stored raw of a WhatsApp event, if it has exactly the shape above and a usable message key. */
export function asWaRaw(raw: unknown): WaRaw | null {
  if (!checkWaRaw(raw)) return null;
  const r = raw as WaRaw;
  return stanzaKey(r.id) && (!r.quoted || stanzaKey(r.quoted.id)) ? r : null;
}
