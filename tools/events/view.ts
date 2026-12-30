// What intake computes for an event (docs/phase-2b.md §4.2 steps 1, 3, 5): the dedupe check, `addressed`, the model-facing `view` and the first `seen`.
// addressed comes from the tools' own records through wakeRequest, never the source's word. The view has names and our ids only (closed schema), never a number or WhatsApp id.
import type { Db } from 'mongodb';
import { evaluate, wakeRequest } from 'ottis/rules';
import { CHAT_OR_PANEL, MSG } from '../defs/index.ts';
import { toolsAjv } from '../defs/validate.ts';
import { EVENT_ID } from '../audit.ts';
// Shared with get_history: names, mentions and who is hidden are decided the same way in both.
import { cutPoints, hiddenAuthor, maskMentions, safeName, stripFormat } from '../names.ts';
import { PERSON_ID } from '../openwa/types.ts';
import type { Actor } from './actor.ts';
import type { TalkLine } from './carlos.ts';
import { ACTIONS, cutoff, EVENT_KINDS, EVENTS, localTimeDay, QUESTIONS, timeZoneOf } from './model.ts';
import type { ChatDoc, Directory, EventDoc, EventView, RuleDoc, SeenMessage } from './model.ts';
import { asWaRaw, MAX_TEXT, messageFromWaRaw, stanzaKey, waDedupeKey } from './raw.ts';
import type { WaQuoted } from './raw.ts';
// an Ottis message carrying a session's words is never quoted to the model as written
import { SESSION_TEXT_SHOWN, sessionTextKeys } from '../session/hidden.ts';

export const NAMED_RULE = 'rule:wake.named';
/** The latest sends in the window that a follow-up looks through. */
const FOLLOW_UP_ACTIONS = 20;
/** The talk page's thread, as the view and send_message name it (5.6). */
export const PANEL_CHAT = Object.freeze({ id: 'panel', name: 'Talk page', type: 'panel' as const });

export interface IntakeFacts {
  chatId: string | null;
  addressed: boolean;
  view: EventView;
  seen: { messages: SeenMessage[]; chats: unknown[] };
}

export type FactsResult = { ok: true; facts: IntakeFacts } | { ok: false; code: string };

export interface FactsContext {
  db: Db;
  directory: Directory;
  rules: readonly RuleDoc[];
  now: Date;
}

const fail = (code: string): FactsResult => ({ ok: false, code });

/** The chat of a WhatsApp id or a directory id. */
const chatOf = (dir: Directory, ref: string): ChatDoc | null => dir.chat(ref) ?? dir.chatByWaId(ref);

/** True when rule:wake.named is enabled and its condition holds for this wake request. */
export function namedMatch(rules: readonly RuleDoc[], request: unknown): boolean {
  const rule = rules.find((r) => r._id === NAMED_RULE);
  if (!rule || rule.enabled !== true || rule.when === undefined) return false;
  try {
    return evaluate(rule.when, request, rule._id).ok === true;
  } catch {
    return false; // a malformed condition is refused by the loader; here it simply does not match
  }
}

/** True when a key is one of the messages Ottis sent (a send, or a question to the owner). */
export async function sentByOttis(db: Db, key: string): Promise<boolean> {
  for (const coll of [ACTIONS, QUESTIONS]) {
    if (await db.collection(coll).findOne({ sentKeys: key }, { projection: { _id: 1 } })) return true;
  }
  return false;
}

/** Where isFollowUp reads Ottis's sent actions and the earlier events: the collections, or the listener's views of them (migration 0009). */
export interface FollowUpSources {
  actions: string;
  events: string;
}
const COLLECTIONS: FollowUpSources = Object.freeze({ actions: ACTIONS, events: EVENTS });

/** A follow-up: Ottis sent in this chat within the window before this message, under an earlier addressed event from the same sender (read from the actions, never the event's outcome). */
export async function isFollowUp(db: Db, event: Pick<EventDoc, '_id' | 'at'>, chatId: string, sender: string, windowSec: unknown, from: FollowUpSources = COLLECTIONS): Promise<boolean> {
  if (!Number.isSafeInteger(windowSec) || (windowSec as number) <= 0) return false;
  const at = event.at.getTime();
  const sent = await db
    .collection(from.actions)
    .find({ status: 'sent', chatId, sentAt: { $gte: new Date(at - (windowSec as number) * 1000), $lte: event.at }, eventId: { $ne: event._id } }, { projection: { eventId: 1 } })
    .sort({ sentAt: -1 })
    .limit(FOLLOW_UP_ACTIONS)
    .toArray();
  const eventIds = [...new Set(sent.map((a) => a.eventId).filter((id): id is string => typeof id === 'string'))];
  if (!eventIds.length) return false;
  const prior = await db
    .collection<EventDoc>(from.events)
    .findOne({ _id: { $in: eventIds }, chatId, addressed: true, 'raw.sender': sender, at: { $gte: cutoff(event.at), $lte: event.at } }, { projection: { _id: 1 } });
  return prior !== null;
}

/** A display name the model may see (tools/names.ts: never an id or a number in disguise); null otherwise. */
const nameOf = safeName;

/** Who wrote the quoted message (its author field, else its serialized id), or null when no person can be named; and whether it was Ottis's. */
export function quotedAuthor(q: WaQuoted): { author: string | null; fromMe: boolean | null } {
  const parts = q.id.split('_');
  const fromMe = parts.length >= 3 && (parts[0] === 'true' || parts[0] === 'false') ? parts[0] === 'true' : null;
  const author = [q.author, fromMe === null ? null : parts[3], fromMe === false ? parts[1] : null].find((v) => typeof v === 'string' && PERSON_ID.test(v));
  return { author: author ?? null, fromMe };
}

function quotedFrom(dir: Directory, author: string | null, ottis: boolean): string | null {
  const ottisIds = dir.settings?.ottis?.waIds ?? [];
  if (ottis || (author !== null && ottisIds.includes(author))) return 'Ottis';
  return author ? nameOf(dir.personByWaId(author)?.name) : null;
}

async function waFacts(event: EventDoc, actor: Actor, ctx: FactsContext): Promise<FactsResult> {
  const raw = asWaRaw(event.raw);
  if (!raw) return fail('bad-raw');
  // The gate refuses these; an event that has one anyway did not come through it.
  if (raw.fromMe) return fail('from-me');
  if (actor.excluded === true) return fail('excluded-person');
  const dir = ctx.directory;
  const chat = chatOf(dir, raw.chat);
  if (!chat) return fail('unknown-chat');
  // Step 1: the key must name this very message in this chat, so one message is one event. A listener's names the chat by
  // its directory id only (as harness/listener/admit.js writes it), so the same message cannot come in twice under two keys.
  const keyed = event.dedupeKey === waDedupeKey(chat._id, raw) || (event.source !== 'listener' && event.dedupeKey === waDedupeKey(raw.chat, raw));
  if (!keyed) return fail('dedupe-key');
  const key = stanzaKey(raw.id) as string;
  const quotedKey = raw.quoted ? stanzaKey(raw.quoted.id) : null;
  const quotesOttis = quotedKey !== null && (await sentByOttis(ctx.db, quotedKey));
  // A quote of an excluded person, or of no readable author, is hidden, and its key never goes into seen.
  const quote = raw.quoted && quotedKey ? quotedAuthor(raw.quoted) : null;
  const quoteOttis = quotesOttis || quote?.fromMe === true;
  const quoteHidden = quote !== null && hiddenAuthor(dir, quote.author, quoteOttis);
  const quoteSession = quote !== null && quotedKey !== null && !quoteHidden && (await sessionTextKeys(ctx.db, [quotedKey])).has(quotedKey);
  const followUp = await isFollowUp(ctx.db, event, chat._id, raw.sender, dir.settings?.followUpWindowSec);
  const request = wakeRequest({ msg: messageFromWaRaw(raw), sentKeys: quotesOttis ? [quotedKey] : [], isFollowUp: followUp }, dir, ctx.now.toISOString());
  const m = request.message as { kind: string; mentionsOttis: boolean; quotesOttis: boolean; followUp: boolean };
  const addressed = m.mentionsOttis === true || m.quotesOttis === true || m.followUp === true || namedMatch(ctx.rules, request) || chat.type === 'dm';
  const person = dir.personByWaId(raw.sender);
  const carlosIds = dir.carlos?.waIds ?? [];
  const view: EventView = {
    event_id: event._id,
    kind: 'wa-message',
    time_local: localTimeDay(event.at, timeZoneOf(dir)),
    chat: { id: chat._id, name: nameOf(chat.name), type: chat.type === 'dm' ? 'dm' : 'group' },
    sender: { name: nameOf(person?.name), in_contacts: person !== null, from_carlos: actor.trust === 'carlos-whatsapp' },
    addressed,
    mentions_carlos: raw.mentions.some((id) => carlosIds.includes(id)),
    forwarded: raw.isForwarded !== false,
    message: {
      id: key,
      // without format characters, mentions named, cut again to the schema's bound
      text: cutPoints(maskMentions(dir, stripFormat(raw.body)), MAX_TEXT),
      quoted:
        raw.quoted && quotedKey && quote
          ? quoteHidden
            ? { id: quotedKey, text: '[hidden]', from: null }
            : quoteSession
              ? { id: quotedKey, text: SESSION_TEXT_SHOWN, from: 'Ottis' }
              : { id: quotedKey, text: cutPoints(maskMentions(dir, stripFormat(raw.quoted.body)), MAX_TEXT), from: quotedFrom(dir, quote.author, quoteOttis) }
          : null,
      media: m.kind === 'text' ? null : { type: raw.type },
    },
    answers_question: null,
  };
  const messages: SeenMessage[] = [{ id: key, chatId: chat._id }, ...(quotedKey && quotedKey !== key && !quoteHidden ? [{ id: quotedKey, chatId: chat._id }] : [])];
  return { ok: true, facts: { chatId: chat._id, addressed, view, seen: { messages, chats: [] } } };
}

// A talk line's hidden characters, as the panel refuses and shows them (panel/lib/server/talk.ts, panel/lib/ui/text.ts); a line written another way is shown without them.
const TALK_HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u;
const VISIBLE_BASE = /[^\s\p{Z}\p{C}\p{M}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}/u;
const SKIN_TONE = /\p{Emoji_Modifier}/u;

/** A talk line's text without hidden characters (a backstop to the panel's refusal). */
export function withoutHidden(text: string): string {
  const cps = Array.from(text);
  const kept = (i: number): boolean => {
    const c = cps[i] as string;
    if (c === '\t' || c === '\n' || !TALK_HIDDEN.test(c)) return true;
    if (c === '\uFE0E' || c === '\uFE0F') return i > 0 && VISIBLE_BASE.test(cps[i - 1] as string);
    if (c !== '\u200D') return false;
    let before = i - 1;
    if (before > 0 && (cps[before] === '\uFE0F' || SKIN_TONE.test(cps[before] as string))) before -= 1;
    return before >= 0 && PICTOGRAPH.test(cps[before] as string) && i + 1 < cps.length && PICTOGRAPH.test(cps[i + 1] as string);
  };
  return cps.filter((_, i) => kept(i)).join('');
}

function talkFacts(event: EventDoc, line: TalkLine, ctx: FactsContext): FactsResult {
  const carlos = ctx.directory.carlos;
  const view: EventView = {
    event_id: event._id,
    kind: 'carlos-session',
    time_local: localTimeDay(event.at, timeZoneOf(ctx.directory)),
    chat: { ...PANEL_CHAT },
    sender: { name: nameOf(carlos?.name), in_contacts: true, from_carlos: true },
    addressed: true,
    mentions_carlos: false,
    forwarded: false,
    // the line's own text, read again from ottistools_talk, without hidden characters
    message: { id: null, text: withoutHidden(line.text), quoted: null, media: null },
    answers_question: null,
  };
  return { ok: true, facts: { chatId: null, addressed: true, view, seen: { messages: [], chats: [] } } };
}

/** The other kinds' views, with the common fields. A reminder is addressed only if set under an addressed event (§4.3). */
function otherFacts(event: EventDoc, ctx: FactsContext): FactsResult {
  const raw = event.raw;
  const chatRef = typeof raw.chatId === 'string' ? raw.chatId : null;
  const chat = chatRef ? ctx.directory.chat(chatRef) : null;
  if (chatRef && !chat) return fail('unknown-chat');
  const addressed = event.kind === 'reminder' && raw.addressed === true;
  // a reminder's text names it (rem: id and topic) so the model can cancel it
  const lead = event.kind === 'reminder' && typeof raw.reminderId === 'string' ? `Reminder ${raw.reminderId} (${typeof raw.topic === 'string' ? raw.topic : ''}): ` : '';
  const text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT) : typeof raw.note === 'string' ? `${lead}${raw.note}`.slice(0, MAX_TEXT) : null;
  const view: EventView = {
    event_id: event._id,
    kind: event.kind,
    time_local: localTimeDay(event.at, timeZoneOf(ctx.directory)),
    chat: chat ? { id: chat._id, name: nameOf(chat.name), type: chat.type === 'dm' ? 'dm' : 'group' } : null,
    sender: null,
    addressed,
    mentions_carlos: false,
    forwarded: false,
    message: text !== null ? { id: null, text, quoted: null, media: null } : null,
    answers_question: null,
  };
  return { ok: true, facts: { chatId: chat ? chat._id : null, addressed, view, seen: { messages: [], chats: [] } } };
}

/** Steps 1, 3 and 5 for one event whose actor is known. */
export async function intakeFacts(event: EventDoc, actor: Actor, line: TalkLine | undefined, ctx: FactsContext): Promise<FactsResult> {
  if (event.kind === 'wa-message') return waFacts(event, actor, ctx);
  if (event.kind === 'carlos-session') return line ? talkFacts(event, line, ctx) : fail('not-carlos');
  // The other kinds come from the tools themselves, keyed by their own prefixes.
  const prefix = { 'session-request': 'req:', reminder: 'rem:', schedule: 'brief:' }[event.kind];
  if (!prefix || !event.dedupeKey.startsWith(prefix)) return fail('dedupe-key');
  return otherFacts(event, ctx);
}

// --- The view's closed schema ---------------------------------------------------------------------

const ajv = toolsAjv();
const nullable = (schema: object) => ({ anyOf: [{ type: 'null' }, schema] });
// A name is never id-shaped (x@y) or a number: five numeric characters in a row, or seven anywhere
// (tools/names.ts safeName, which every name in the view comes through).
const NOT_ID_OR_NUMBER = { type: 'string', pattern: '\\S@\\S|\\p{N}{5}|^[^\\p{N}]*(?:\\p{N}[^\\p{N}]*){7}' };
const NAME = { type: 'string', minLength: 1, maxLength: 200, not: NOT_ID_OR_NUMBER };
const msgId = { type: 'string', maxLength: 40, pattern: MSG };

/** A question's id (tools/handlers/questions.ts). */
export const QUESTION_ID = '^q:[0-9a-f]{20}$';
/** The longest text answers_question carries. */
export const ANSWER_TEXT_MAX = 300;
/** What became of a question's proposed action: waiting, held, awaiting approval, rejected, refused, expired, unknown (never to be sent again), or done. */
export const PROPOSED_STATUSES = ['waiting', 'held', 'awaiting-approval', 'rejected', 'refused', 'expired', 'unknown', 'done'] as const;
// what the question an event answers was, for the model (docs/phase-2b.md §6.2): ids and short text only
const SHORT = { type: 'string', minLength: 1, maxLength: ANSWER_TEXT_MAX, not: NOT_ID_OR_NUMBER };
const ANSWERS_QUESTION = {
  type: 'object',
  additionalProperties: false,
  required: ['question_id', 'ref', 'matched_by', 'asked_by', 'question', 'target_chat', 'proposed'],
  properties: {
    question_id: { type: 'string', maxLength: 30, pattern: QUESTION_ID },
    ref: { type: 'string', pattern: '^[A-Z]{4}$' },
    // 6.2's rules: a quote of the question, its ref at the start, or the owner's next message.
    matched_by: { enum: ['quote', 'ref', 'next-message'] },
    // Ottis, or the session that asked.
    asked_by: nullable(NAME),
    question: nullable(SHORT),
    target_chat: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name'],
      properties: { id: { type: 'string', maxLength: 120, pattern: '^chat:[a-z0-9]+(-[a-z0-9]+)*$' }, name: nullable(NAME) },
    }),
    // A code-built question's proposed action (5.4): its tool, recipient, text (send_message only)
    // and what became of it (PROPOSED_STATUSES: waiting is for a yes tied to the question).
    proposed: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['tool', 'to', 'text', 'status'],
      properties: { tool: { enum: ['send_message', 'relay'] }, to: nullable(NAME), text: nullable(SHORT), status: { enum: PROPOSED_STATUSES } },
    }),
  },
};
const checkView = ajv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['event_id', 'kind', 'time_local', 'chat', 'sender', 'addressed', 'mentions_carlos', 'forwarded', 'message', 'answers_question'],
  properties: {
    event_id: { type: 'string', maxLength: 30, pattern: EVENT_ID },
    kind: { enum: [...EVENT_KINDS] },
    time_local: { type: 'string', maxLength: 60, pattern: '^[0-9]{4}-[0-9]{2}-[0-9]{2} (Mon|Tue|Wed|Thu|Fri|Sat|Sun) [0-9]{2}:[0-9]{2} [A-Za-z][A-Za-z _-]{0,40}$' },
    chat: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'type'],
      properties: { id: { type: 'string', maxLength: 120, pattern: CHAT_OR_PANEL }, name: nullable(NAME), type: { enum: ['group', 'dm', 'panel'] } },
    }),
    sender: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['name', 'in_contacts', 'from_carlos'],
      properties: { name: nullable(NAME), in_contacts: { type: 'boolean' }, from_carlos: { type: 'boolean' } },
    }),
    addressed: { type: 'boolean' },
    mentions_carlos: { type: 'boolean' },
    forwarded: { type: 'boolean' },
    message: nullable({
      type: 'object',
      additionalProperties: false,
      required: ['id', 'text', 'quoted', 'media'],
      properties: {
        id: nullable(msgId),
        text: { type: 'string', maxLength: MAX_TEXT },
        quoted: nullable({
          type: 'object',
          additionalProperties: false,
          required: ['id', 'text', 'from'],
          properties: { id: msgId, text: { type: 'string', maxLength: MAX_TEXT }, from: nullable(NAME) },
        }),
        media: nullable({ type: 'object', additionalProperties: false, required: ['type'], properties: { type: { type: 'string', pattern: '^[a-z0-9_-]{1,40}$' } } }),
      },
    }),
    answers_question: nullable(ANSWERS_QUESTION),
  },
});

/** True when a view has exactly 4.2's shape, with our ids only. */
export const isView = (view: unknown): view is EventView => checkView(view) === true;

const checkAnswers = ajv.compile(ANSWERS_QUESTION);
/** True when answers_question has exactly its closed shape. */
export const isAnswersQuestion = (v: unknown): v is Record<string, unknown> => checkAnswers(v) === true;
