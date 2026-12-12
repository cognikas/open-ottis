// The read tools and no_action (docs/phase-2b.md §5.6 rows 1, 2 and 12). Reads have no engine request: the guard
// is here. get_history: the event's own chat, or another only under the owner's events; an excluded person's
// chat is not read and their messages (or any whose author cannot be read) are dropped or "[hidden]".
// list_chats: owner's events only; never content. The model gets names and our ids only (a WhatsApp id or
// phone-shaped name never reaches it); chat text is data, cut and stripped; every id it can name later was
// shown under this event (addSeen).
import { randomInt } from 'node:crypto';
import { addSeen } from '../events/seen.ts';
import { isCarlosTrust } from '../events/actor.ts';
import { updateClaim } from '../events/claims.ts';
import { localTime, timeZoneOf } from '../events/model.ts';
import type { Directory } from '../events/model.ts';
import type { HandlerContext, HandlerOutcome, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import type { ToolResult } from '../errors.ts';
import { cutPoints, hiddenAuthor, maskMentions, safeName, senderName, stripFormat, UNKNOWN_CHAT } from '../names.ts';
import { HISTORY_WINDOW, MAX_CHATS, OpenWaError } from '../openwa/types.ts';
import type { WaChat, WaMessage } from '../openwa/types.ts';
import { isExcludedChat, isSeenIn, resolveChat, seenChatId, seenChats } from './ids.ts';
import type { SeenChat } from './ids.ts';
import type { HandlerDeps } from './index.ts';
// Ottis's messages that carry a session's words are never shown as written.
import { SESSION_TEXT_SHOWN, sessionTextKeys } from '../session/hidden.ts';

/** The limits' defaults (the schema's `default` is documentation only: tools/defs/index.ts). */
const DEFAULT_LIMIT = 20;
/** Each text, and each quoted text, at most this many characters (§5.6 row 1). */
export const MAX_LINE_TEXT = 1000;
export const CUT_MARK = '[…cut]';
/** The whole result at about 6,000 tokens, estimated as a bound (never undercounted). */
export const RESULT_TOKENS = 6000;
export const ASCII_PER_TOKEN = 3;
/** Room kept per line for its id, in tokens. */
const ID_TOKENS = 17;
/** Chats asked of OpenWA beyond the limit, so leaving excluded DMs out still fills it. */
const LIST_SPARE = 20;

const MEDIA_LABELS: Readonly<Record<string, string>> = Object.freeze({
  image: '[image]',
  video: '[video]',
  audio: '[audio]',
  ptt: '[voice note]',
  voice: '[voice note]',
  document: '[document]',
  sticker: '[sticker]',
  location: '[location]',
  vcard: '[contact card]',
  multi_vcard: '[contact cards]',
});
const TEXT_TYPES = new Set(['chat', 'text']);
/** The media whose body may be a caption the sender wrote. */
const CAPTIONED = new Set(['image', 'video', 'document']);
/** A quoted body that is one long run of base64: media data, never text. */
const MEDIA_DATA = /^[A-Za-z0-9+/=_-]{200,}$/;

const done = (result: ToolResult, audit?: HandlerOutcome['audit']): HandlerOutcome => (audit ? { result, audit } : { result });

/** The directory of the policy the call read. */
const directoryOf = (ctx: HandlerContext): Directory | null => (ctx.policy?.directory as Directory | undefined) ?? null;

const isCarlosEvent = (ctx: HandlerContext): boolean => isCarlosTrust(String(ctx.event.actor.trust));

export function readHandlers(deps: HandlerDeps): ToolHandlers {
  return {
    get_history: (ctx) => getHistory(deps, ctx),
    list_chats: (ctx) => listChats(deps, ctx),
    no_action: (ctx) => noAction(deps, ctx),
  };
}

// --- get_history ------------------------------------------------------------------------------------

interface HistoryInput {
  chat_id: string;
  limit?: number;
  before_id?: string;
  include_ids?: boolean;
}

const OWN_CHAT_ONLY = "Under this event you may read only the event's own chat; other chats only when the event is from Carlos.";

async function getHistory(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const dir = directoryOf(ctx);
  if (!dir) return done(toolError('unavailable'));
  const input = ctx.input as unknown as HistoryInput;
  const event = ctx.event;
  const audit = { targetChatId: input.chat_id };
    // The read guard first, so a refusal under someone else's event says nothing of other chats.
  if (!isCarlosEvent(ctx) && input.chat_id !== event.doc.chatId) return done(toolError('not-allowed', OWN_CHAT_ONLY), audit);
  const resolved = resolveChat(input.chat_id, event, dir);
  if (!resolved.ok) return done(resolved.result, audit);
  const target = resolved.target;
  if (isExcludedChat(dir, target)) return done(toolError('not-allowed', 'That chat is with an excluded person, so it is never read (excluded-person).'), audit);
  if (input.before_id !== undefined && !isSeenIn(event, target, input.before_id)) {
    return done(toolError('unknown-message', 'before_id must be a message id you were shown in this chat under this event.'), audit);
  }

  let messages: WaMessage[];
  try {
    messages = await deps.openwa.messages(target.waId, { limit: input.limit ?? DEFAULT_LIMIT, ...(input.before_id !== undefined ? { beforeKey: input.before_id } : {}) });
  } catch (err) {
    return done(readFailure(err), audit);
  }

    // Which messages and quotes are Ottis's own with a session's words in them (only Ottis's can be).
  const ottis = messages.flatMap((m) => [...(m.fromMe ? [m.key] : []), ...(m.quoted && m.quoted.fromMe !== false ? [m.quoted.key] : [])]);
  let session = new Set<string>();
  try {
    if (ottis.length) session = await sessionTextKeys(deps.db(), ottis);
  } catch {
    return done(toolError('unavailable', 'The chat could not be read now; nothing was read.'), audit);
  }
  const lines = historyLines(dir, messages, session);
  const { kept, cut } = fitResult(lines, input.include_ids === true);
  const shown = kept.map((l) => l.view);
  if (input.include_ids === true && kept.length) {
    let stored: Set<string>;
    try {
      const r = await addSeen(deps.db(), ctx.eventId, { messages: kept.map((l) => ({ id: l.key, chatId: seenChatId(target) })) });
      stored = new Set(r.messages.map((m) => m.id));
    } catch {
      return done(toolError('unavailable', 'The ids could not be kept, so nothing is shown; read again.'), audit);
    }
    kept.forEach((l, i) => {
      if (stored.has(l.key)) shown[i] = { id: l.key, ...l.view };
    });
  }
  return done(toolOk({ messages: shown, ...(cut ? { note: 'Older messages were left out to keep the result short.' } : {}) }), audit);
}

/** An adapter failure as the model gets it (§5.7): nothing was read in any case. */
function readFailure(err: unknown): ToolResult {
  const code = err instanceof OpenWaError ? err.code : null;
  if (code === 'out-of-window') return toolError('unknown-message', `History reaches back only ${HISTORY_WINDOW} messages, and that message is older.`);
  if (code === 'unknown-message') return toolError('unknown-message', 'That message is not in this chat.');
  if (code === 'unknown-chat') return toolError('unknown-chat', 'That chat cannot be read: WhatsApp does not know it.');
  return toolError('unavailable', 'WhatsApp could not be read now; nothing was read.');
}

interface Line {
  key: string;
  view: Record<string, unknown>;
}

/** The messages as the model sees them, oldest first, without excluded people's or unreadable authors'; a session's words are SESSION_TEXT_SHOWN. */
function historyLines(dir: Directory, messages: WaMessage[], session: ReadonlySet<string>): Line[] {
  const tz = timeZoneOf(dir);
  const dropped = new Set<string>();
  const kept: WaMessage[] = [];
  for (const m of messages) {
    if (hiddenAuthor(dir, m.sender, m.fromMe)) dropped.add(m.key);
    else kept.push(m);
  }
  return kept.map((m) => {
    const view: Record<string, unknown> = {
      from: senderName(dir, m.sender, m.fromMe),
      time: m.timestamp !== null ? localTime(new Date(m.timestamp * 1000), tz) : null,
      text: session.has(m.key) ? SESSION_TEXT_SHOWN : textOf(dir, m),
    };
    if (m.isForwarded) view.forwarded = true;
    const q = m.quoted;
    if (q) {
      view.quoted =
        dropped.has(q.key) || hiddenAuthor(dir, q.author, q.fromMe)
          ? { text: '[hidden]' }
          : { from: senderName(dir, q.author, q.fromMe), text: session.has(q.key) ? SESSION_TEXT_SHOWN : MEDIA_DATA.test(q.body) ? '[media]' : shownText(dir, q.body) };
    }
    return { key: m.key, view };
  });
}

/** A text as shown: without format characters, mentions named, cut. */
export const shownText = (dir: Directory, s: string): string => cutText(maskMentions(dir, stripFormat(s)));

/** A message's text: a text as written, media as its label. */
export function textOf(dir: Directory, m: WaMessage): string {
  if (TEXT_TYPES.has(m.type)) return shownText(dir, m.body);
  const label = MEDIA_LABELS[m.type] ?? (m.hasMedia ? '[media]' : /^[a-z_]{1,30}$/.test(m.type) ? `[${m.type}]` : '[message]');
  const caption = CAPTIONED.has(m.type) ? shownText(dir, m.body) : '';
  return caption.trim() ? `${label} ${caption}` : label;
}

/** At most MAX_LINE_TEXT characters (code points), then the cut mark. */
function cutText(s: string): string {
  const cut = cutPoints(s, MAX_LINE_TEXT);
  return cut.length < s.length ? `${cut}${CUT_MARK}` : cut;
}

/** A bound on a text's tokens. */
function tokensOf(s: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    if ((ch.codePointAt(0) as number) < 0x80) ascii += 1;
    else other += 1;
  }
  return ascii / ASCII_PER_TOKEN + other;
}

/** The newest lines that fit the result's token bound; older ones are left out. */
function fitResult(lines: Line[], withIds: boolean): { kept: Line[]; cut: boolean } {
  let room = RESULT_TOKENS;
  let from = lines.length;
  while (from > 0) {
    const size = tokensOf(JSON.stringify((lines[from - 1] as Line).view)) + 1 + (withIds ? ID_TOKENS : 0);
    if (size > room) break;
    room -= size;
    from -= 1;
  }
  return { kept: lines.slice(from), cut: from > 0 };
}

// --- list_chats -------------------------------------------------------------------------------------

const REF_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** A new ref: 12 random letters and digits. */
export function newRef(): string {
  let tail = '';
  for (let i = 0; i < 12; i++) tail += REF_ALPHABET[randomInt(REF_ALPHABET.length)];
  return `ref:${tail}`;
}

async function listChats(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const dir = directoryOf(ctx);
  if (!dir) return done(toolError('unavailable'));
  if (!isCarlosEvent(ctx)) return done(toolError('not-allowed', 'list_chats is only for events from Carlos.'));
  const limit = (ctx.input as { limit?: number }).limit ?? DEFAULT_LIMIT;
  let chats: WaChat[];
  try {
    chats = await deps.openwa.chats({ limit: Math.min(MAX_CHATS, limit + LIST_SPARE) });
  } catch {
    return done(toolError('unavailable', 'WhatsApp could not be read now; nothing was read.'));
  }
    // A chat listed again under this event keeps the ref it was given.
  const given = new Map(seenChats(ctx.event).map((c) => [c.waId, c.ref]));
  const rows: { id: string; name: string; type: 'group' | 'dm'; last: string | null }[] = [];
  const minted: SeenChat[] = [];
  const tz = timeZoneOf(dir);
  const byActivity = [...chats].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0));
  for (const c of byActivity) {
    if (rows.length >= limit) break;
    const chat = dir.chatByWaId(c.chat);
    if (isExcludedChat(dir, { waId: c.chat, chat })) continue;
    let id: string;
    if (chat) id = chat._id;
    else {
      const ref = given.get(c.chat);
      if (ref) id = ref;
      else {
        id = newRef();
        minted.push({ ref: id, waId: c.chat });
      }
    }
    const name = safeName(chat?.name) ?? (c.isGroup ? null : safeName(dir.personByWaId(c.chat)?.name)) ?? safeName(c.name) ?? UNKNOWN_CHAT;
    rows.push({ id, name, type: c.isGroup ? 'group' : 'dm', last: c.timestamp !== null ? localTime(new Date(c.timestamp * 1000), tz) : null });
  }
    // A new ref not stored could not be named later: it is not shown.
  const notKept = new Set(minted.map((c) => c.ref));
  if (minted.length) {
    try {
      for (const c of (await addSeen(deps.db(), ctx.eventId, { chats: minted })).chats) notKept.delete((c as SeenChat).ref);
    } catch {
      return done(toolError('unavailable', 'The chat handles could not be kept, so nothing is shown; list again.'));
    }
  }
  return done(toolOk({ chats: rows.filter((r) => !notKept.has(r.id)) }));
}

// --- no_action --------------------------------------------------------------------------------------

async function noAction(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const claim = ctx.event.claim;
    // An end call always holds a claim; without one the reason could not be kept.
  if (!claim) return done(toolError('unavailable'));
  try {
    await updateClaim(deps.db(), claim, { reason: (ctx.input as { reason: string }).reason });
  } catch {
    return done(toolError('unavailable', 'The reason could not be kept; nothing was done. Call no_action again.'));
  }
  return done(toolOk({ status: 'ok' }));
}
