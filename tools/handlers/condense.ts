// The box side of the brief and the catch-up (docs/phase-2b.md §9): condensing a group, finding
// commitments, and the fallback when the box cannot answer. Chat text reaches the box only in the user
// turn, between the markers of tools/prompts/summary.ts; the box's answer is never acted on, only shown
// (commitments only after the quote check). Bounded by MAX_CALLS_*, PROMPT_TOKENS and RUN_BUDGET_MS.
import type { BoxCallInput, BoxResult } from 'ottis/harness/box';
import { CHAT_CLOSE, CHAT_OPEN, COMMITMENTS_SYSTEM, SUMMARY_SYSTEM } from '../prompts/summary.ts';
import { cutPoints, stripFormat } from '../names.ts';
import { fold } from './pending.ts';

/** The slice of the box client the summaries use. */
export interface BoxCaller {
  call(input: BoxCallInput): Promise<BoxResult>;
}

export const MAX_CALLS_CATCH_UP = 10;
export const MAX_CALLS_BRIEF = 15;
/** A group with more new messages than this is condensed by the box. */
export const CONDENSE_OVER = 8;
/** A group's full text, when the box could not condense it. */
export const FALLBACK_CHARS = 3000;
export const CUT_MARK = '[…cut]';
/** The user turn's own bound, in estimated tokens (never undercounted). */
export const PROMPT_TOKENS = 24_000;
/** A summary or a candidate field, at most this long. */
const MAX_SUMMARY_CHARS = 1500;
const MAX_CANDIDATES = 10;
/** A commitment's quote must be at least this long. */
export const MIN_QUOTE = 10;

/** A bound on a text's tokens. */
export function estimateTokens(s: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of s) {
    if ((ch.codePointAt(0) as number) < 0x80) ascii += 1;
    else other += 1;
  }
  return ascii / 3 + other;
}

/** The newest of these lines that fit `tokens`; `left` is how many older ones were left out. */
export function fitLines(lines: readonly string[], tokens: number): { kept: string[]; left: number } {
  let room = tokens;
  let from = lines.length;
  while (from > 0) {
    const size = estimateTokens(lines[from - 1] as string) + 1;
    if (size > room) break;
    room -= size;
    from -= 1;
  }
  return { kept: lines.slice(from), left: from };
}

/** At most `max` characters, then the cut marker. */
export function cutAt(s: string, max: number): string {
  const cut = cutPoints(s, max);
  return cut.length < s.length ? `${cut}\n${CUT_MARK}` : cut;
}

/** A run ends well inside the event lease. */
export const RUN_BUDGET_MS = 6 * 60 * 1000;
/** A box call starts only if this much of the budget remains (slot wait and call timeout, with slack). */
export const MIN_CALL_MS = 2 * 60 * 1000;

/** What one run has used of the box, shared by its condensing and commitment calls. */
export interface BoxRun {
  box: BoxCaller | undefined;
  maxCalls: number;
  calls: number;
  /** Set by the first box-busy or box-paused: nothing more is asked. */
  down: boolean;
  /** The clock (ms), and when the run started. */
  now: () => number;
  startedAt: number;
}

export const newRun = (box: BoxCaller | undefined, maxCalls: number, now: () => number = Date.now): BoxRun => ({ box, maxCalls, calls: 0, down: false, now, startedAt: now() });

const canAsk = (run: BoxRun): boolean => run.box !== undefined && !run.down && run.calls < run.maxCalls && run.now() + MIN_CALL_MS <= run.startedAt + RUN_BUDGET_MS;

/** One summary-kind call. The answer's text, or null when the box did not give one (and `run.down` when it is busy or paused). */
async function ask(run: BoxRun, system: string, user: string): Promise<string | null> {
  if (!canAsk(run) || !run.box) return null;
  run.calls += 1;
  let result: BoxResult;
  try {
    result = await run.box.call({ kind: 'summary', system, messages: [{ role: 'user', content: user }] });
  } catch {
    return null;
  }
  if (!result.ok) {
    if (result.code === 'box-busy' || result.code === 'box-paused') run.down = true;
    return null;
  }
  const text = result.content
    .filter((b) => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('')
    .trim();
  return text || null;
}

const BREAKS = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/g;

/** One line of data for the box: control characters and line breaks out, the data markers neutralized, so nothing can close the block. */
export function dataLine(s: string): string {
  return stripFormat(s)
    .replace(BREAKS, ' ')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/<{3,}/g, (m) => '‹'.repeat(m.length))
    .replace(/>{3,}/g, (m) => '›'.repeat(m.length))
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** The user turn: the chat blocks between the markers. A message line is "| <text>"; a chat header "## <name>" (both one line). */
const userTurn = (body: string[]): string => `${CHAT_OPEN}\n${body.join('\n')}\n${CHAT_CLOSE}`;
const messageLine = (l: string): string => `| ${dataLine(l)}`;
const header = (name: string): string => `## ${dataLine(name)}`;

/** One group's condensable messages, summarized by the box: its text, or null when it could not. */
export async function condenseGroup(run: BoxRun, name: string, lines: readonly string[]): Promise<string | null> {
  if (!canAsk(run) || lines.length === 0) return null;
  const { kept, left } = fitLines(lines.map(messageLine), PROMPT_TOKENS);
  const body = [header(name), ...(left > 0 ? [`[${left} earlier messages left out]`] : []), ...kept];
  const answer = await ask(run, SUMMARY_SYSTEM, userTurn(body));
  if (answer === null) return null;
  return cutAt(stripFormat(answer), MAX_SUMMARY_CHARS);
}

// --- Commitments -----------------------------------------------------------------------------------

/** What the box reads of one chat for the commitments (parallel arrays, one entry per message). */
export interface CommitmentSource {
  chat: string;
  lines: string[];
  texts: string[];
  senders: string[];
    /** Each sender's identity: internal, never shown. */
  senderKeys: string[];
}

/** A candidate is bound to the message it quotes: `sender` and `said` are that message's own, never the box's. */
export interface Candidate {
  sender: string;
  said: string;
  what: string;
  due: string | null;
  chat: string;
}

const MAX_FIELD = 200;
const oneLine = (s: string): string => cutPoints(dataLine(s), MAX_FIELD);

/** The JSON array in the box's answer, or null. */
function jsonArray(text: string): unknown[] | null {
  const open = text.indexOf('[');
  const close = text.lastIndexOf(']');
  if (open < 0 || close <= open) return null;
  try {
    const v: unknown = JSON.parse(text.slice(open, close + 1));
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Keeps only the candidates whose `quote` is a verbatim substring of the messages of exactly ONE sender
 * (as pending.ts checkQuote). Null when the answer is not a JSON array at all.
 */
export function keepCandidates(answer: string, sources: readonly CommitmentSource[]): Candidate[] | null {
  const items = jsonArray(answer);
    // An array with no object in it is not an answer in the asked form.
  if (items === null || (items.length > 0 && !items.some((i) => i !== null && typeof i === 'object' && !Array.isArray(i)))) return null;
  const messages = sources.flatMap((s) => s.texts.map((t, i) => ({ chat: s.chat, sender: s.senders[i] ?? '', key: s.senderKeys[i] ?? '', text: fold(t) })));
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.what !== 'string' || typeof c.quote !== 'string') continue;
    if (c.due !== null && c.due !== undefined && typeof c.due !== 'string') continue;
    const quote = fold(c.quote);
    if (quote.length < MIN_QUOTE) continue;
    const from = messages.filter((m) => m.key !== '' && m.text.includes(quote));
    if (from.length === 0 || new Set(from.map((m) => m.key)).size !== 1) continue;
    const first = from[0] as (typeof from)[number];
    if (seen.has(first.text)) continue;
    const what = oneLine(c.what);
    if (!what) continue;
    seen.add(first.text);
    out.push({ sender: oneLine(first.sender), said: cutPoints(dataLine(first.text), MAX_FIELD), what, due: typeof c.due === 'string' && c.due.trim() ? oneLine(c.due) : null, chat: first.chat });
    if (out.length >= MAX_CANDIDATES) break;
  }
  return out;
}

/** Packs of sources that each fit one call: a chat's lines never split unless one chat alone is too large. */
export function packSources(sources: readonly CommitmentSource[]): CommitmentSource[][] {
  const packs: CommitmentSource[][] = [];
  let current: CommitmentSource[] = [];
  let room = PROMPT_TOKENS;
  for (const s of sources) {
    const fit = fitLines(s.lines.map(messageLine), PROMPT_TOKENS);
    const cut: CommitmentSource = fit.left > 0 ? { chat: s.chat, lines: s.lines.slice(fit.left), texts: s.texts.slice(fit.left), senders: s.senders.slice(fit.left), senderKeys: s.senderKeys.slice(fit.left) } : s;
    const size = estimateTokens(cut.lines.map(messageLine).join('\n')) + cut.lines.length + 10;
    if (size > room && current.length) {
      packs.push(current);
      current = [];
      room = PROMPT_TOKENS;
    }
    current.push(cut);
    room -= size;
  }
  if (current.length) packs.push(current);
  return packs;
}

/** What the commitments step came to: the verified candidates, and whether the box gave a usable answer at all. */
export interface Commitments {
  candidates: Candidate[];
    /** False when no pack got a JSON-array answer. */
  checked: boolean;
}

/** Asks the box for commitments, pack by pack, while the run has calls left; keeps only the verified ones. */
export async function findCommitments(run: BoxRun, sources: readonly CommitmentSource[]): Promise<Commitments> {
  const candidates: Candidate[] = [];
  let checked = false;
  for (const pack of packSources(sources.filter((s) => s.lines.length > 0))) {
    if (!canAsk(run)) break;
    const body = pack.flatMap((s) => [header(s.chat), ...s.lines.map(messageLine)]);
    const answer = await ask(run, COMMITMENTS_SYSTEM, userTurn(body));
    if (answer === null) continue;
    const kept = keepCandidates(answer, pack);
    if (kept === null) continue;
    checked = true;
    candidates.push(...kept);
    if (candidates.length >= MAX_CANDIDATES) break;
  }
  return { candidates: candidates.slice(0, MAX_CANDIDATES), checked };
}
