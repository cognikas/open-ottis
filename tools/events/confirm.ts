// Confirming a Carlos message with OpenWA (docs/phase-3.md §6). A listener's event carries its sender as written, so before
// it gets carlos-whatsapp trust intake reads the chat's last messages through the tools' OpenWA adapter and finds it by key.
// Confirmed only when the message is recent by its own timestamp, the event's time agrees with that timestamp, exactly one
// message has the key, and every field the tools read from the raw matches it as the view would read it.
// One confirmer per intake. When OpenWA says it is not ready, no chat is asked for BREAK_MS; when one chat's read fails while
// OpenWA is ready, only that chat waits, CHAT_BREAK_MS. Each chat's last read is kept CACHE_MS, and answers only for the
// messages it holds: a message it lacks is read again. Intake gets one word back, and logs the event id and code only.
import { HISTORY_WINDOW, OpenWaError, PERSON_ID } from '../openwa/types.ts';
import type { OpenWa, WaMessage } from '../openwa/types.ts';
import { cutoff } from './model.ts';
import type { Directory } from './model.ts';
import { stanzaKey, textual } from './raw.ts';
import type { WaRaw } from './raw.ts';
import { quotedAuthor } from './view.ts';

/** The fields compared, in this order. `quoted` is the quote's key, text, whether it was Ottis's, and who wrote it. */
export const CONFIRMED_FIELDS = Object.freeze(['key', 'chat', 'sender', 'fromMe', 'type', 'body', 'timestamp', 'quoted', 'mentions', 'isForwarded'] as const);
export type ConfirmedField = (typeof CONFIRMED_FIELDS)[number];

/** confirmed; unconfirmed (stale, not found while OpenWA is ready, found twice, or a field differs); unavailable (OpenWA could not be asked, or is not ready: intake waits). */
export type Confirmation = 'confirmed' | 'unconfirmed' | 'unavailable';

/** The longest one OpenWA call may take; the adapter's own read timeout is shorter. */
export const CONFIRM_TIMEOUT_MS = 30_000;
/** After OpenWA said it is not ready, how long the confirmer answers unavailable for every chat without asking. */
export const BREAK_MS = 30_000;
/** After one chat's read failed while OpenWA was ready, how long that chat alone waits. */
export const CHAT_BREAK_MS = 10_000;
/** How long a chat's read is kept. */
export const CACHE_MS = 5_000;
const MAX_CACHED_CHATS = 100;
const MAX_CLOSED_CHATS = 1_000;
/**
 * How far an event's time may fall before its message's timestamp: the listener sets one to the other (harness/listener/admit.js
 * eventAt), or to the time it read a message stamped more than 2 minutes ahead.
 */
export const TIME_SKEW_MS = 10 * 60 * 1000;

const persons = (list: readonly string[]): string[] => list.filter((x) => PERSON_ID.test(x));
const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Who a quoted author is to the view: Ottis, a directory person (by id), someone outside the directory, or nobody. */
function whoIs(dir: Directory, waId: string | null): string | null {
  if (waId === null) return null;
  if ((dir.settings?.ottis?.waIds ?? []).includes(waId)) return 'ottis';
  return dir.personByWaId(waId)?._id ?? 'outside';
}

/** True when both sides have the same quote, read as the view reads it (tools/events/view.ts). */
function sameQuote(raw: WaRaw, msg: WaMessage, dir: Directory): boolean {
  const r = raw.quoted;
  const m = msg.quoted;
  if (r === null || m === null) return r === m;
  const rq = quotedAuthor(r);
  return (
    stanzaKey(r.id) === m.key &&
    r.body === (textual(m.type) ? m.body : '') &&
    rq.fromMe === m.fromMe &&
    whoIs(dir, rq.author) === whoIs(dir, m.author)
  );
}

/** The first field in which the stored raw and OpenWA's message differ, or null when every one matches. Mentions are compared as people only. */
export function differingField(raw: WaRaw, msg: WaMessage, dir: Directory): ConfirmedField | null {
  const same: Record<ConfirmedField, boolean> = {
    key: stanzaKey(raw.id) !== null && stanzaKey(raw.id) === msg.key,
    chat: raw.chat === msg.chat,
    sender: raw.sender === msg.sender,
    fromMe: raw.fromMe === msg.fromMe,
    type: raw.type === msg.type,
    body: raw.body === msg.body,
    timestamp: raw.timestamp === msg.timestamp,
    quoted: sameQuote(raw, msg, dir),
    mentions: sameList(persons(raw.mentions), persons(msg.mentions)),
    isForwarded: raw.isForwarded === msg.isForwarded,
  };
  return CONFIRMED_FIELDS.find((f) => !same[f]) ?? null;
}

/** True when the message is under 24 h old by its own timestamp, and the event's time agrees with that timestamp as the listener sets it. */
export function inTime(raw: WaRaw, eventAt: Date, now: Date): boolean {
  if (raw.timestamp === null) return false;
  const stamped = raw.timestamp * 1000;
  return stamped > cutoff(now).getTime() && eventAt.getTime() <= stamped && eventAt.getTime() >= stamped - TIME_SKEW_MS;
}

class ReadTimeout extends Error {
  override name = 'ReadTimeout';
}

async function withinTimeout<T>(read: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeout()), ms);
    timer.unref();
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface ConfirmerOptions {
  now?: () => number;
  timeoutMs?: number;
  breakMs?: number;
  chatBreakMs?: number;
  cacheMs?: number;
}

export function createConfirmer(openwa: OpenWa, opts: ConfirmerOptions = {}) {
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? CONFIRM_TIMEOUT_MS;
  const breakMs = opts.breakMs ?? BREAK_MS;
  const chatBreakMs = opts.chatBreakMs ?? CHAT_BREAK_MS;
  const cacheMs = opts.cacheMs ?? CACHE_MS;
  let closedUntil = 0;
  /** Chats whose read failed while OpenWA was ready, and until when they wait. */
  const chatsClosed = new Map<string, number>();
  const reads = new Map<string, { at: number; list: WaMessage[] }>();

  async function healthy(): Promise<boolean> {
    try {
      return (await withinTimeout(openwa.health(), timeoutMs)) === true;
    } catch {
      return false;
    }
  }

  /** Drops what is out of date, then keeps at most `max` entries, the newest. */
  function trim<T>(map: Map<string, T>, stale: (v: T, t: number) => boolean, max: number): void {
    const t = now();
    for (const [k, v] of map) if (stale(v, t)) map.delete(k);
    for (const k of map.keys()) {
      if (map.size <= max) break;
      map.delete(k);
    }
  }

  function keep(chat: string, list: WaMessage[]): void {
    reads.delete(chat);
    reads.set(chat, { at: now(), list });
    trim(reads, (r, t) => t - r.at > cacheMs, MAX_CACHED_CHATS);
  }

  /** A failed read: every chat waits if OpenWA says it is not ready, else this chat alone. */
  async function failed(chat: string): Promise<Confirmation> {
    if (!(await healthy())) closedUntil = now() + breakMs;
    else {
      chatsClosed.delete(chat);
      chatsClosed.set(chat, now() + chatBreakMs);
      trim(chatsClosed, (until, t) => t >= until, MAX_CLOSED_CHATS);
    }
    return 'unavailable';
  }

  /** One raw against OpenWA's answer; not found is unconfirmed only while OpenWA says it is ready. */
  async function ask(raw: WaRaw, key: string, dir: Directory): Promise<Confirmation> {
    const judge = (found: WaMessage[]): Confirmation => (found.length === 1 && differingField(raw, found[0] as WaMessage, dir) === null ? 'confirmed' : 'unconfirmed');
    const kept = reads.get(raw.chat);
    if (kept && now() - kept.at <= cacheMs) {
      const found = kept.list.filter((m) => m.key === key);
      if (found.length) return judge(found);
    }
    const notFound = async (): Promise<Confirmation> => {
      if (await healthy()) return 'unconfirmed';
      closedUntil = now() + breakMs;
      return 'unavailable';
    };
    let history: unknown;
    try {
      history = await withinTimeout(openwa.messages(raw.chat, { limit: HISTORY_WINDOW }), timeoutMs);
    } catch (err) {
      if (err instanceof OpenWaError && err.code === 'invalid-input') return 'unconfirmed';
      return err instanceof OpenWaError && err.code === 'unknown-chat' ? notFound() : failed(raw.chat);
    }
    if (!Array.isArray(history)) return failed(raw.chat);
    const list = (history as unknown[]).filter((m): m is WaMessage => m !== null && typeof m === 'object' && typeof (m as WaMessage).key === 'string');
    keep(raw.chat, list);
    const found = list.filter((m) => m.key === key);
    return found.length ? judge(found) : notFound();
  }

  /** True while this chat (or, with none, every chat) is answered unavailable without asking. */
  const resting = (chat?: string): boolean => now() < closedUntil || (chat !== undefined && now() < (chatsClosed.get(chat) ?? 0));

  return {
    /** OpenWA's word on one stored raw, on this directory. Never throws. */
    async confirm(raw: WaRaw, dir: Directory): Promise<Confirmation> {
      const key = stanzaKey(raw.id);
      if (key === null) return 'unconfirmed';
      if (resting(raw.chat)) return 'unavailable';
      return ask(raw, key, dir);
    },
    resting,
  };
}

export type Confirmer = ReturnType<typeof createConfirmer>;
