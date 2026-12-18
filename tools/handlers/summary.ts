// catch_up and brief (docs/phase-2b.md §5.6 rows 3 and 4, §9). The TOOL writes the summary and delivers it as
// the owner's own message, so the model never holds it and cannot relay it; the model gets counts only.
// Excluded people's messages and unreadable authors are dropped first; a group over 8 new messages is
// condensed by the box (condense.ts). A brief adds pending items, due reminders and commitment candidates
// (nothing is sent to anyone). Delivery in parts of at most PART_CHARS. A failure before anything went out
// is `unavailable`.
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import type { HandlerContext, HandlerOutcome, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import { isCarlosTrust } from '../events/actor.ts';
import { updateClaim } from '../events/claims.ts';
import { ACTIONS, DAY_MS, localTime, timeZoneOf } from '../events/model.ts';
import type { Directory } from '../events/model.ts';
import { isFollowUp, namedMatch, sentByOttis } from '../events/view.ts';
import type { RuleDoc } from '../events/model.ts';
import { wakeRequest } from 'ottis/rules';
import { safeName, UNKNOWN_CHAT, hiddenAuthor, senderName } from '../names.ts';
import { HISTORY_WINDOW, MAX_CHATS, MAX_TEXT } from '../openwa/types.ts';
import type { OpenWaMode, WaMessage } from '../openwa/types.ts';
import { CUT_MARK, CONDENSE_OVER, FALLBACK_CHARS, MAX_CALLS_BRIEF, MAX_CALLS_CATCH_UP, condenseGroup, cutAt, findCommitments, newRun } from './condense.ts';
import type { BoxRun, CommitmentSource } from './condense.ts';
import { isCarlosChat } from './guard.ts';
import { isExcludedChat, resolveChat } from './ids.ts';
import type { ResolvedChat } from './ids.ts';
import type { HandlerDeps } from './index.ts';
import { shownText, textOf } from './read.ts';
import { hasSecrets } from './content.ts';
import { messageCarlos, noticeCarlos, replyCarlos } from './send.ts';
import type { SendDeps } from './send.ts';
import { notShadowWork } from './shadow.ts';
import type { SendChat, SendDirectory } from './facts.ts';

const PENDING: string = list.tools.pending;
const REMINDERS: string = list.tools.reminders;

/** A group is shown in at most this many sections per run; the rest are counted. */
export const MAX_GROUPS = 10;
/** A delivered part, in characters: well under WhatsApp's 4096 with a signature added. */
export const PART_CHARS = 3500;
/** At most this many parts per run; more is cut with a marker. */
export const MAX_PARTS = 8;
/** A brief covers the last 24 hours. */
export const BRIEF_WINDOW_MS = DAY_MS;
/** A catch-up reaches back at most this far (the schema's "at most 7 days back"). */
const MAX_BACK_MS = 7 * DAY_MS;
/** A clock skew allowed for `since` and a message's time. */
const SKEW_MS = 2 * 60 * 1000;
const MAX_PENDING = 15;
const MAX_REMINDERS = 15;
const MAX_QUOTE_SHOWN = 200;
/** DM sections in one run (their number is capped, not their text). */
export const MAX_DMS = 20;
/** Names listed after "and N more direct chats". */
const MAX_DM_NAMES = 5;
/** A pending item open longer than this is marked in the brief (§10). */
const STALE_PENDING_MS = 7 * DAY_MS;
/** At most this many deliveries of each kind per event: one brief, two catch-ups. */
const MAX_PER_EVENT = { brief: 1, catch_up: 2 } as const;
export const HIDDEN_CODE = '[hidden: looks like a code]';
/** The rule that refuses a text holding a secret (rules/defaults/send.json). */
const SECRETS_RULE = 'rule:send.secrets';
const CUT_SECTIONS = '[…cut: 000 sections left out]';
/** The words the `english` obligation checks for a brief's notice: fixed, ours. */
const BRIEF_ENGLISH = 'Here is your brief for the day, with what is new.';
const REPLY_TEMPLATE = '{text}';

const done = (result: HandlerOutcome['result'], audit?: HandlerOutcome['audit']): HandlerOutcome => (audit ? { result, audit } : { result });

export function summaryHandlers(deps: HandlerDeps): ToolHandlers {
  return {
    catch_up: (ctx) => catchUp(deps, ctx),
    brief: (ctx) => brief(deps, ctx),
  };
}

// --- The messages ---------------------------------------------------------------------------------

/** One new message, as shown to the owner and to the box. */
interface Line {
    /** "11-24 09:15 Name: text" */
  text: string;
    /** The message's own text as shown (for the quote check). */
  body: string;
    /** Ottis's own, media, or one that would have woken Ottis: kept as written in a condensed group. */
  verbatim: boolean;
  own: boolean;
    /** The sender's name as the directory gives it. */
  sender: string;
    /** The sender's identity: internal, never shown or sent to the box. */
  senderKey: string;
    /** Asked lazily: would this message have woken Ottis? */
  wakes?: () => Promise<boolean>;
}

interface Section {
  chatId: string;
  name: string;
  group: boolean;
    /** The owner's own chat, or a DM: always in full. */
  full: boolean;
  /** A DM that is not the owner's own chat: the ones capped at MAX_DMS. */
  dm: boolean;
  lines: Line[];
  /** The newest message's time: the sections are ordered by it. */
  last: number;
  /** True when history's window was all new: older ones could not be read. */
  windowFull: boolean;
}

const chatName = (c: { name?: string } | null | undefined): string => safeName(c?.name) ?? UNKNOWN_CHAT;

/** True when this message would have woken Ottis: the same test intake applies to `addressed` (tools/events/view.ts); falls back to "mentions or quotes Ottis" if the check cannot run. */
async function wouldWake(deps: HandlerDeps, dir: SendDirectory, rules: readonly RuleDoc[], chat: SendChat, waId: string, m: WaMessage, fallback: boolean): Promise<boolean> {
  try {
    const q = m.quoted;
    const ottisIds = dir.settings?.ottis?.waIds ?? [];
    const sender = m.sender ?? waId;
    const quotesOttis = q !== null && (q.fromMe === true || (q.author !== null && ottisIds.includes(q.author)) || (await sentByOttis(deps.db(), q.key)));
    const msg = {
      id: `${m.fromMe}_${waId}_${m.key}`,
      chatId: waId,
      from: sender,
      author: sender,
      fromMe: m.fromMe,
      type: m.type,
      body: m.body,
      timestamp: m.timestamp,
      ...(q ? { quotedMessage: { id: `${q.fromMe === true}_${waId}_${q.key}` } } : {}),
      mentionedJidList: m.mentions,
      isForwarded: m.isForwarded,
    };
    const at = new Date((m.timestamp as number) * 1000);
    const followUp = await isFollowUp(deps.db(), { _id: '', at }, chat._id, sender, dir.settings?.followUpWindowSec);
    const request = wakeRequest({ msg, sentKeys: quotesOttis && q ? [q.key] : [], isFollowUp: followUp }, dir, at.toISOString()) as { message: { mentionsOttis: boolean; quotesOttis: boolean; followUp: boolean } };
    const f = request.message;
    return f.mentionsOttis || f.quotesOttis || f.followUp || namedMatch(rules, request) || chat.type === 'dm';
  } catch {
    return fallback;
  }
}

const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;
/** A message's text on one line. */
const foldBreaks = (s: string): string => s.replace(BREAKS, ' ');
/** A message that looks like a code or a secret is hidden, so one such line cannot stop the whole delivery. */
const maskSecret = (s: string): string => (hasSecrets(s) ? HIDDEN_CODE : s);

/** The new messages of one chat, without excluded people's or unreadable authors', as lines. */
async function readSection(deps: HandlerDeps, dir: SendDirectory, rules: readonly RuleDoc[], chat: SendChat, waId: string, sinceMs: number, untilMs: number): Promise<Section | null> {
  let messages: WaMessage[];
  try {
    messages = await deps.openwa.messages(waId, { limit: HISTORY_WINDOW });
  } catch {
    return null;
  }
  const tz = timeZoneOf(dir);
  const ottisIds = dir.settings?.ottis?.waIds ?? [];
  const fresh = messages.filter((m) => m.timestamp !== null && m.timestamp * 1000 >= sinceMs && m.timestamp * 1000 <= untilMs + SKEW_MS);
  const lines: Line[] = [];
  let last = 0;
  const group = chat.type !== 'dm';
  for (const m of fresh) {
    if (hiddenAuthor(dir, m.sender, m.fromMe)) continue;
    const own = m.fromMe || (m.sender !== null && ottisIds.includes(m.sender));
    const body = foldBreaks(maskSecret(textOf(dir, m)));
    const media = !(m.type === 'chat' || m.type === 'text');
    const q = m.quoted;
    const simple = m.mentions.some((id) => ottisIds.includes(id)) || (q !== null && (q.fromMe === true || (q.author !== null && ottisIds.includes(q.author))));
    const sender = senderName(dir, m.sender, m.fromMe);
    const when = localTime(new Date((m.timestamp as number) * 1000), tz).slice(5, 16);
    const asked = group && !isCarlosChat(chat) && !own && !media;
    lines.push({
      text: `${when} ${sender}: ${body}`,
      body,
      sender,
      senderKey: own ? 'ottis' : (m.sender ?? ''),
      verbatim: own || media || (asked && simple),
      own,
      ...(asked && !simple ? { wakes: () => wouldWake(deps, dir, rules, chat, waId, m, false) } : {}),
    });
    last = Math.max(last, m.timestamp as number);
  }
  if (!lines.length) return null;
  return { chatId: chat._id, name: chatName(chat), group, full: !group || isCarlosChat(chat), dm: !group && !isCarlosChat(chat), lines, last, windowFull: messages.length >= HISTORY_WINDOW && fresh.length === messages.length };
}

/** A section's text when it comes in full (or as the box's fallback, with `cut`). */
function fullText(s: Section, cut: boolean): string {
  const n = s.lines.length;
  const head = `${s.name} (${n} new ${n === 1 ? 'message' : 'messages'}${s.windowFull ? '; older ones could not be read' : ''})`;
  const body = s.lines.map((l) => l.text).join('\n');
  return `${head}\n${cut ? cutAt(body, FALLBACK_CHARS) : body}`;
}

/** What one section came to: its text, and whether the box wrote part of it. */
async function renderSection(run: BoxRun, s: Section): Promise<{ text: string; condensed: boolean }> {
  if (s.full || s.lines.length <= CONDENSE_OVER) return { text: fullText(s, false), condensed: false };
    // Only for a group that is rendered and condensed is each message asked whether it would have woken Ottis.
  for (const l of s.lines) if (!l.verbatim && l.wakes) l.verbatim = await l.wakes();
  const verbatim = s.lines.filter((l) => l.verbatim);
  const rest = s.lines.filter((l) => !l.verbatim);
  // Nothing to condense: every message is one that stays as written.
  if (!rest.length) return { text: fullText(s, false), condensed: false };
  const summary = await condenseGroup(
    run,
    s.name,
    rest.map((l) => l.text),
  );
  if (summary === null) return { text: fullText(s, true), condensed: false };
  const n = s.lines.length;
  const head = `${s.name} (${n} new messages, condensed${s.windowFull ? '; older ones could not be read' : ''})`;
  const kept = verbatim.length ? `\nKept as written:\n${verbatim.map((l) => l.text).join('\n')}` : '';
  return { text: `${head}\n${summary}${kept}`, condensed: true };
}

/** The sections for these chats, ordered: DMs and the owner's chats first, then groups, each by newest message. */
async function gather(deps: HandlerDeps, ctx: HandlerContext, dir: SendDirectory, input: { chatIds?: string[]; sinceMs: number; untilMs: number }): Promise<{ ok: true; sections: Section[]; moreDms: string[] } | { ok: false; result: HandlerOutcome['result'] }> {
  const targets: { chat: SendChat; waId: string }[] = [];
  if (input.chatIds) {
    for (const id of input.chatIds) {
      const r = resolveChat(id, ctx.event, dir);
      if (!r.ok) return { ok: false, result: r.result };
      const t: ResolvedChat = r.target;
      if (isExcludedChat(dir, t)) return { ok: false, result: toolError('not-allowed', 'That chat is with an excluded person, so it is never read (excluded-person).') };
      const chat = t.chat ? dir.chat(t.chat._id) : null;
            // A chat outside the directory has no rules to read it by: it is not summarized.
      if (!chat) return { ok: false, result: toolError('unknown-chat', 'That chat is not one Ottis keeps; nothing was read.') };
      targets.push({ chat, waId: t.waId });
    }
  } else {
    let chats;
    try {
      chats = await deps.openwa.chats({ limit: MAX_CHATS });
    } catch {
      return { ok: false, result: toolError('unavailable', 'WhatsApp could not be read now; nothing was delivered.') };
    }
    for (const c of [...chats].sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))) {
      if ((c.timestamp ?? 0) * 1000 < input.sinceMs) continue;
      const chat = dir.chatByWaId(c.chat);
      if (!chat || isExcludedChat(dir, { waId: c.chat, chat }) || chat.monitoring?.mode === 'off' || isCarlosChat(chat)) continue;
      targets.push({ chat, waId: c.chat });
    }
  }
  const rules = ((ctx.policy?.ruleset as { rules?: RuleDoc[] } | undefined)?.rules ?? []) as readonly RuleDoc[];
  const sections: Section[] = [];
  for (const t of targets) {
    const s = await readSection(deps, dir, rules, t.chat, t.waId, input.sinceMs, input.untilMs);
    if (s) sections.push(s);
  }
  sections.sort((a, b) => Number(b.full) - Number(a.full) || b.last - a.last);
    // DMs come in full, so their number is capped: the newest MAX_DMS, then a line naming the rest.
  const kept: Section[] = [];
  const moreDms: string[] = [];
  let dms = 0;
  for (const sec of sections) {
    if (sec.dm && ++dms > MAX_DMS) moreDms.push(sec.name);
    else kept.push(sec);
  }
  return { ok: true, sections: kept, moreDms };
}

// --- The run ---------------------------------------------------------------------------------------

/** One piece of the text to deliver; a counted one is a chat section. */
interface Piece {
  text: string;
  section?: { condensed: boolean };
}

/** Renders the sections (groups past MAX_GROUPS counted, not shown) into pieces. */
async function renderAll(run: BoxRun, sections: Section[]): Promise<{ pieces: Piece[]; shown: Section[]; more: number }> {
  const pieces: Piece[] = [];
  const shown: Section[] = [];
  let groups = 0;
  let more = 0;
  for (const sec of sections) {
    if (!sec.full) {
      groups += 1;
      if (groups > MAX_GROUPS) {
        more += 1;
        continue;
      }
    }
    const r = await renderSection(run, sec);
    pieces.push({ text: r.text, section: { condensed: r.condensed } });
    shown.push(sec);
  }
  return { pieces, shown, more };
}

/** The lines after the sections that say what was left out. */
function tails(more: number, moreDms: readonly string[]): Piece[] {
  const out: Piece[] = [];
  if (moreDms.length) {
    const names = moreDms.slice(0, MAX_DM_NAMES).join(', ');
    out.push({ text: `…and ${moreDms.length} more direct ${moreDms.length === 1 ? 'chat' : 'chats'}: ${names}${moreDms.length > MAX_DM_NAMES ? ' and others' : ''}.` });
  }
  if (more > 0) out.push({ text: `…and ${more} more group ${more === 1 ? 'chat' : 'chats'} with new messages.` });
  return out;
}

const sourcesOf = (sections: readonly Section[]): CommitmentSource[] =>
  sections.map((sec) => {
    const theirs = sec.lines.filter((l) => !l.own);
    return { chat: sec.name, lines: theirs.map((l) => l.text), texts: theirs.map((l) => l.body), senders: theirs.map((l) => l.sender), senderKeys: theirs.map((l) => l.senderKey) };
  });

/** The text cut into parts, and where in the source each part ends. */
export interface Split {
  texts: string[];
    /** Offset in the source text just after each part's last character. */
  ends: number[];
  cut: boolean;
}

/** At most `n` UTF-16 units, never ending between the halves of a surrogate pair. */
function headUnits(s: string, n: number): string {
  let end = Math.min(n, s.length);
  const last = s.charCodeAt(end - 1);
  if (end < s.length && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/** Splits a text into parts of at most `limit` UTF-16 units, at line breaks where it can, never inside a surrogate pair, at most MAX_PARTS; a longer text ends in `marker`. */
export function splitParts(text: string, limit = PART_CHARS, marker = `\n${CUT_MARK}`): Split {
  const texts: string[] = [];
  const ends: number[] = [];
  let cur = '';
  let curEnd = 0;
  let offset = 0;
  const push = (): void => {
    if (cur) {
      texts.push(cur);
      ends.push(curEnd);
    }
    cur = '';
  };
  for (const line of text.split('\n')) {
    const lineStart = offset;
    offset += line.length + 1;
    let rest = line;
    let at = lineStart;
    while (rest.length > limit) {
      const head = headUnits(rest, limit);
      push();
      texts.push(head);
      at += head.length;
      ends.push(at);
      rest = rest.slice(head.length);
    }
    if (cur && cur.length + 1 + rest.length > limit) push();
    cur = cur ? `${cur}\n${rest}` : rest;
    curEnd = lineStart + line.length;
  }
  push();
  if (texts.length <= MAX_PARTS) return { texts, ends, cut: false };
  const keptTexts = texts.slice(0, MAX_PARTS);
  const keptEnds = ends.slice(0, MAX_PARTS);
  const last = keptTexts[MAX_PARTS - 1] as string;
  const start = (keptEnds[MAX_PARTS - 1] as number) - last.length;
  const head = headUnits(last, limit - marker.length);
  keptTexts[MAX_PARTS - 1] = `${head}${marker}`;
  keptEnds[MAX_PARTS - 1] = start + head.length;
  return { texts: keptTexts, ends: keptEnds, cut: true };
}

/** splitParts's texts. */
export const parts = (text: string, limit = PART_CHARS): string[] => splitParts(text, limit).texts;

/** Room left in a part for what the delivery adds: a chat's signature and its line breaks. */
const SIGNATURE_ROOM = 300;

/** What goes into one part at most: under WhatsApp's and our own cap once a signature is added. */
const partLimit = (): number => Math.min(PART_CHARS, MAX_TEXT - SIGNATURE_ROOM);

interface Delivered {
  state: 'all' | 'partial' | 'none' | 'unknown';
  /** Parts that went out. */
  sent: number;
    /** Shadow mode: every part that went was drafted. */
  drafted: boolean;
    /** The rule that stopped a part, when one did. */
  rule: string | null;
}

/** Sends the parts one by one, stopping at the first that did not go. Never throws. */
async function deliver(deps: HandlerDeps, ctx: HandlerContext, texts: string[]): Promise<Delivered> {
  const claim = ctx.event.claim;
  const policy = ctx.policy;
  if (!claim || !policy) return { state: 'none', sent: 0, rule: null, drafted: false };
  const base: SendDeps = { db: deps.db, openwa: deps.openwa, mode: deps.mode, raise: deps.raise, ...(deps.now ? { now: deps.now } : {}) };
  const doc = ctx.event.doc;
  let sent = 0;
  let drafts = 0;
  for (const text of texts) {
    let status: string;
    let rule: string | null = null;
    try {
      const d =
        doc.kind === 'schedule'
          ? await messageCarlos(base, { action: claim, policy, now: ctx.now, kind: 'notify', text, english: BRIEF_ENGLISH })
          : await replyCarlos(base, { action: claim, policy, now: ctx.now, kind: 'notify', template: REPLY_TEMPLATE, vars: { text }, answering: { id: ctx.event.id, kind: doc.kind, chatId: doc.chatId ?? null, raw: doc.raw } });
      status = d.status;
      rule = d.ruleId;
    } catch {
      status = 'failed';
    }
    if (status === 'unknown') return { state: 'unknown', sent, rule, drafted: false };
    // Partly delivered: drafted when every part that went was a draft.
    if (status !== 'sent' && status !== 'drafted' && status !== 'posted') return { state: sent > 0 ? 'partial' : 'none', sent, rule, drafted: sent > 0 && drafts === sent };
    sent += 1;
    if (status === 'drafted') drafts += 1;
  }
  return { state: 'all', sent, rule: null, drafted: sent > 0 && drafts === sent };
}

interface Counts {
  chats: number;
  condensed: number;
  full: number;
}

/** The receipt, or the error when nothing (or maybe something) went out. */
function receipt(d: Delivered, b: Counts): HandlerOutcome['result'] {
  const counts = { delivered_to: 'carlos', chats: b.chats, condensed: b.condensed, full: b.full };
  if (d.state === 'all') return toolOk(counts);
  if (d.state === 'partial') return toolOk({ ...counts, note: 'Part of it could not be delivered; do not send it again.' });
  if (d.state === 'unknown') return toolError('unavailable', 'It may have been delivered; do not send it again.');
  return toolError('unavailable', 'Carlos could not be reached now; nothing was delivered.');
}

async function keepReceipt(deps: HandlerDeps, ctx: HandlerContext, b: Counts, calls: number): Promise<void> {
  if (!ctx.event.claim) return;
  try {
    await deps.db().collection(ACTIONS).updateOne({ eventId: ctx.event.claim.eventId, toolUseId: ctx.event.claim.toolUseId, 'claim.state': 'running' } as never, { $set: { summary: { chats: b.chats, condensed: b.condensed, full: b.full, boxCalls: calls } }, $unset: { delivering: '' } } as never);
  } catch {
        // The receipt is a record only; the delivery is what counts.
  }
}

/** Cuts the pieces into parts, delivers them, and counts only the sections really delivered. */
async function sendPieces(deps: HandlerDeps, ctx: HandlerContext, dir: SendDirectory, pieces: Piece[], what: string, calls: number): Promise<HandlerOutcome> {
  const text = pieces.map((p) => p.text).join('\n\n');
  const split = splitParts(text, partLimit(), `\n${CUT_SECTIONS}`);
  const ends: number[] = [];
  let at = 0;
  for (const p of pieces) {
    at += p.text.length;
    ends.push(at);
    at += 2;
  }
  const sectionsIn = (covered: number): Piece[] => pieces.filter((p, i) => p.section && (ends[i] as number) <= covered);
  if (split.cut) {
    const left = pieces.filter((p) => p.section).length - sectionsIn(split.ends[split.ends.length - 1] as number).length;
    const last = split.texts.length - 1;
    split.texts[last] = (split.texts[last] as string).replace(CUT_SECTIONS, left > 0 ? `[…cut: ${left} ${left === 1 ? 'section' : 'sections'} left out]` : CUT_MARK);
  }
  const slot = await takeSlot(deps, ctx);
  if (slot !== 'taken') return done(slot === 'over' ? OVER_CAP[ctx.tool as 'brief' | 'catch_up'] : toolError('unavailable'));
  const d = await deliver(deps, ctx, split.texts);
  const delivered = sectionsIn(d.sent > 0 ? (split.ends[d.sent - 1] as number) : -1);
  const condensed = delivered.filter((p) => p.section?.condensed).length;
  const counts = { chats: delivered.length, condensed, full: delivered.length - condensed };
  if (d.state !== 'none') await keepReceipt(deps, ctx, counts, calls);
  else await releaseSlot(deps, ctx);
  if (d.state !== 'all' && d.rule === SECRETS_RULE && ctx.policy && ctx.event.claim) {
    const base: SendDeps = { db: deps.db, openwa: deps.openwa, mode: deps.mode, raise: deps.raise, ...(deps.now ? { now: deps.now } : {}) };
    await noticeCarlos(base, { action: ctx.event.claim, policy: ctx.policy, now: ctx.now, template: 'Your {what} could not be delivered in full because part of it looked like a code or a secret. {rest}', vars: { what, rest: d.state === 'none' ? 'None of it was sent.' : `Part ${d.sent + 1} of ${split.texts.length} stopped; the earlier parts were sent.` } }).catch(() => undefined);
  }
  return done(receipt(d, counts), d.drafted ? { drafted: true } : undefined);
}

/** The run's clock: the handlers' own (tests), else the system's. */
const clockOf = (deps: HandlerDeps): (() => number) => () => (deps.now ? deps.now() : new Date()).getTime();

const directoryOf = (ctx: HandlerContext): SendDirectory | null => (ctx.policy?.directory as SendDirectory | undefined) ?? null;

/** Other calls of this tool under this event that delivered or are delivering. */
const othersOf = (deps: HandlerDeps, ctx: HandlerContext): Promise<number> =>
  deps
    .db()
    .collection(ACTIONS)
    .countDocuments({ eventId: ctx.event.id, tool: ctx.tool, toolUseId: { $ne: ctx.toolUseId }, $or: [{ summary: { $exists: true } }, { delivering: { $exists: true } }] } as never);

/** True when this event already had as many deliveries of this tool as it may (one brief, two catch-ups). */
async function overCap(deps: HandlerDeps, ctx: HandlerContext, tool: 'brief' | 'catch_up'): Promise<boolean> {
  return (await othersOf(deps, ctx)) >= MAX_PER_EVENT[tool];
}

/**
 * Claims the delivery before anything is sent (a `delivering` marker, then a recount): two calls in parallel
 * may both be refused, never both delivered.
 */
async function takeSlot(deps: HandlerDeps, ctx: HandlerContext): Promise<'taken' | 'over' | 'error'> {
  const claim = ctx.event.claim;
  if (!claim) return 'error';
  try {
    await updateClaim(deps.db(), claim, { delivering: ctx.now });
    if ((await othersOf(deps, ctx)) >= MAX_PER_EVENT[ctx.tool as 'brief' | 'catch_up']) {
      await releaseSlot(deps, ctx);
      return 'over';
    }
    return 'taken';
  } catch {
    await releaseSlot(deps, ctx);
    return 'error';
  }
}

async function releaseSlot(deps: HandlerDeps, ctx: HandlerContext): Promise<void> {
  const claim = ctx.event.claim;
  if (!claim) return;
  try {
    await deps.db().collection(ACTIONS).updateOne({ eventId: claim.eventId, toolUseId: claim.toolUseId, 'claim.state': 'running' } as never, { $unset: { delivering: '' } } as never);
  } catch {
        // A marker left behind only keeps this call's slot; the claim's TTL removes it.
  }
}

const OVER_CAP = {
  brief: toolError('duplicate', 'A brief was already delivered under this event; nothing was done.'),
  catch_up: toolError('cap-reached', 'Two catch-ups were already delivered under this event; nothing was done.'),
} as const;

// --- catch_up -------------------------------------------------------------------------------------

async function catchUp(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  if (!isCarlosTrust(String(ctx.event.actor.trust))) return done(toolError('not-allowed', 'catch_up is only for events from Carlos.'));
  const dir = directoryOf(ctx);
  if (!dir || !ctx.policy) return done(toolError('unavailable'));
  const input = ctx.input as { since: string; chat_ids?: string[] };
  const since = new Date(input.since);
  if (Number.isNaN(since.getTime()) || since.getTime() > ctx.now.getTime() + SKEW_MS) return done(toolError('invalid-input', 'since must be a time in the past.'));
  if (since.getTime() < ctx.now.getTime() - MAX_BACK_MS) return done(toolError('invalid-input', 'since may be at most 7 days back.'));
  try {
    if (await overCap(deps, ctx, 'catch_up')) return done(OVER_CAP.catch_up);
  } catch {
    return done(toolError('unavailable'));
  }

  const run = newRun(deps.box, MAX_CALLS_CATCH_UP, clockOf(deps));
  const got = await gather(deps, ctx, dir, { ...(input.chat_ids ? { chatIds: input.chat_ids } : {}), sinceMs: since.getTime(), untilMs: ctx.now.getTime() });
  if (!got.ok) return done(got.result);
  const r = await renderAll(run, got.sections);
  const pieces: Piece[] = [{ text: `What you missed since ${localTime(since, timeZoneOf(dir))}:` }, ...(r.pieces.length ? r.pieces : [{ text: 'Nothing new in your chats.' }]), ...tails(r.more, got.moreDms)];
  return sendPieces(deps, ctx, dir, pieces, 'catch-up', run.calls);
}

// --- brief ----------------------------------------------------------------------------------------

/** The local date (YYYY-MM-DD) of an instant. */
function localDate(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function offsetMs(at: Date, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - (at.getTime() - at.getMilliseconds());
}

/** The instant the local day `date` starts, or null when it is not a real date. */
export function dayStart(date: string, timeZone: string): Date | null {
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(date);
  if (!m) return null;
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (new Date(wall).toISOString().slice(0, 10) !== date) return null;
  const first = wall - offsetMs(new Date(wall), timeZone);
  return new Date(wall - offsetMs(new Date(first), timeZone));
}

/** True when the chat or the person is an excluded person's: such items never appear in a brief. */
function excludedItem(dir: SendDirectory, chatId: unknown, personId: unknown): boolean {
  const chat = typeof chatId === 'string' ? dir.chat(chatId) : null;
  if (chat && isExcludedChat(dir, { waId: chat.waIds[0] ?? '', chat })) return true;
  return typeof personId === 'string' && dir.person(personId)?.excluded === true;
}

const shownSafe = (dir: Directory, s: string): string => foldBreaks(maskSecret(shownText(dir, s)));

async function pendingLines(db: Db, dir: SendDirectory, now: Date, mode: OpenWaMode): Promise<string[]> {
  // Outside shadow mode, items added in shadow are left out: their summaries were written there.
  const items = (await db.collection<Record<string, unknown>>(PENDING).find({ status: 'open', ...notShadowWork(mode) } as never).sort({ at: 1 }).limit(MAX_PENDING * 3 + 1).toArray()).filter((p) => !excludedItem(dir, p.chatId, p.personId));
  const lines = items.slice(0, MAX_PENDING).map((p) => {
    const chat = typeof p.chatId === 'string' ? chatName(dir.chat(p.chatId)) : UNKNOWN_CHAT;
    const reasons = Array.isArray(p.reasons) ? (p.reasons as unknown[]).filter((r): r is string => typeof r === 'string') : [];
    const quote = reasons[0] ? ` — "${shownSafe(dir, reasons[0]).slice(0, MAX_QUOTE_SHOWN)}"` : '';
    const age = p.at instanceof Date ? now.getTime() - p.at.getTime() : 0;
    const old = age > STALE_PENDING_MS ? ` (open ${Math.floor(age / DAY_MS)} days)` : '';
    return `- ${String(p._id)}: ${shownSafe(dir, String(p.summary ?? ''))} (${chat})${old}${quote}`;
  });
  if (items.length > MAX_PENDING) lines.push('…and more.');
  return lines;
}

async function reminderLines(db: Db, dir: SendDirectory, before: Date, tz: string, mode: OpenWaMode): Promise<string[]> {
  // Outside shadow mode, reminders set in shadow are left out (the scheduler expires them).
  const items = (await db.collection<Record<string, unknown>>(REMINDERS).find({ status: 'scheduled', dueAt: { $lt: before }, ...notShadowWork(mode) } as never).sort({ dueAt: 1 }).limit(MAX_REMINDERS * 3 + 1).toArray()).filter((r) => !excludedItem(dir, r.chatId, null));
  const lines = items.slice(0, MAX_REMINDERS).map((r) => {
    const chat = typeof r.chatId === 'string' ? chatName(dir.chat(r.chatId)) : UNKNOWN_CHAT;
    const due = r.dueAt instanceof Date ? localTime(r.dueAt, tz) : 'no time';
    return `- ${String(r._id)}: ${chat}: ${shownSafe(dir, String(r.note ?? ''))} (${due})`;
  });
  if (items.length > MAX_REMINDERS) lines.push('…and more.');
  return lines;
}

async function brief(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const doc = ctx.event.doc;
  if (!isCarlosTrust(String(ctx.event.actor.trust)) && doc.kind !== 'schedule') return done(toolError('not-allowed', 'brief is only for events from Carlos and the morning brief.'));
  const dir = directoryOf(ctx);
  if (!dir || !ctx.policy) return done(toolError('unavailable'));
  const tz = timeZoneOf(dir);
  const date = String((ctx.input as { date: string }).date);
  const start = dayStart(date, tz);
  if (!start) return done(toolError('invalid-input', 'date must be a real date, YYYY-MM-DD.'));
  const today = localDate(ctx.now, tz);
  if (doc.kind === 'schedule') {
    if (doc.raw.date !== date) return done(toolError('invalid-input', `The date of this event is ${String(doc.raw.date)}.`));
  } else if (Math.abs(start.getTime() - (dayStart(today, tz) as Date).getTime()) > DAY_MS) {
    return done(toolError('invalid-input', 'date must be today or a day next to it (local date).'));
  }
  try {
    if (await overCap(deps, ctx, 'brief')) return done(OVER_CAP.brief);
  } catch {
    return done(toolError('unavailable'));
  }

  const run = newRun(deps.box, MAX_CALLS_BRIEF, clockOf(deps));
  const db = deps.db();
  let pending: string[];
  let reminders: string[];
  try {
    pending = await pendingLines(db, dir, ctx.now, deps.mode);
    reminders = await reminderLines(db, dir, new Date(start.getTime() + DAY_MS), tz, deps.mode);
  } catch {
    return done(toolError('unavailable', 'The pending list could not be read; nothing was delivered.'));
  }
  const got = await gather(deps, ctx, dir, { sinceMs: ctx.now.getTime() - BRIEF_WINDOW_MS, untilMs: ctx.now.getTime() });
  if (!got.ok) return done(got.result);
  const r = await renderAll(run, got.sections);
  const commitments = await findCommitments(run, sourcesOf(r.shown));

  const pieces: Piece[] = [{ text: `Brief for ${date}. Messages: the last 24 hours. Reminders: those due by the end of ${date}.` }];
  pieces.push({ text: pending.length ? `Open pending items:\n${pending.join('\n')}` : 'Open pending items: none.' });
  pieces.push({ text: reminders.length ? `Reminders due:\n${reminders.join('\n')}` : 'Reminders due: none.' });
  if (commitments.candidates.length) {
    pieces.push({
      text: `Possible commitments (candidates only; nothing was sent to anyone and no reminder was set). The words are the person's own; the reading after "box:" is the model box's, not checked:\n${commitments.candidates
        .map((c) => `- ${c.sender} said: "${c.said}" (${c.chat}) — box: ${c.what}${c.due ? ` (due: ${c.due})` : ''}`)
        .join('\n')}`,
    });
  } else if (commitments.checked) pieces.push({ text: 'Possible commitments: none found.' });
  else if (r.shown.length) pieces.push({ text: 'Possible commitments: not checked (the model box was not available or did not answer in the expected form).' });
  pieces.push({ text: r.pieces.length ? 'New in the last 24 hours:' : 'New in the last 24 hours: nothing.' });
  pieces.push(...r.pieces, ...tails(r.more, got.moreDms));
  return sendPieces(deps, ctx, dir, pieces, 'brief', run.calls);
}
