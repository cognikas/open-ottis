// What a send came to (docs/phase-2b.md §5.4, §5.7), and the one check of an unknown outcome. A send is never
// retried: 30 s after an `unknown` attempt this sweep reads the chat's history ONCE for a matching message
// (the exact body's hash). Found: marked sent; else it stays not sent and tools.send-unknown is raised.
// Each attempt is an entry of the action's `sends` (or of a notice's attempts); the action's status follows
// them: sent if any went out, else unknown if any may have, else drafted if any was (shadow mode), else failed.
// A drafted attempt is never checked. In shadow mode, and on an action made in shadow (shadow.ts) in any mode, the
// sweep reads nothing: an open attempt is closed as drafted, with no alert. The sweep writes the action directly and never touches the stored result a repeat gets.
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { ToolErrorCode } from '../errors.ts';
import { ACTIONS, EVENTS } from '../events/model.ts';
import type { OpenWa, OpenWaMode, SendFailCode, SendResult, WaMessage } from '../openwa/types.ts';
import { bodyHash } from './content.ts';
import { primaryWaId } from './facts.ts';
import type { SendDirectory } from './facts.ts';
import { seenChats } from './ids.ts';

/** The check runs this long after the attempt (§5.7). */
export const CHECK_AFTER_MS = 30_000;
/** An attempt that never got an answer is checked after this. */
export const STALLED_CHECK_MS = 2 * 60 * 1000;
/** The sweep looks for due checks this often. */
export const SWEEP_MS = 10_000;
/** A check taken but never written is due again after this. */
const CHECK_LEASE_MS = 5 * 60 * 1000;
const SWEEP_BATCH = 20;
/** Messages read back for the check: well within the adapter's window. */
const CHECK_MESSAGES = 50;
/** A sent message's time may be this much before the attempt (clock skew). */
const SKEW_S = 120;
const OPEN = ['unknown', 'sending'];

/** A sent file is matched by type, name and caption hash: 'same' needs one to match; neither means 'maybe', which never marks the file sent or not found (the outcome stays unknown). */
function sameFile(m: WaMessage, s: SendEntry): 'same' | 'maybe' | 'no' {
  if (!m.hasMedia || typeof s.mime !== 'string' || m.mime !== s.mime) return 'no';
  if ((m.filename !== null && m.filename !== s.name) || (m.body !== '' && bodyHash(m.body) !== s.bodyHash)) return 'no';
  return m.filename !== null || m.body !== '' ? 'same' : 'maybe';
}

export interface SendEntry {
  chatId: string;
    /** 'file' is a session's file post. */
  op: 'text' | 'forward' | 'file';
  bodyHash: string;
    /** op 'file': the file's type and name, which the check matches on. */
  mime?: string;
  name?: string;
  at: Date;
    /** drafted: shadow mode, never sent and without a key. */
  status: 'sending' | 'sent' | 'failed' | 'unknown' | 'drafted';
  key?: string;
  code?: string;
  checked?: boolean;
}

/** A notice to the owner about this action (§5.5), as kept on it; question copies are kept the same way. */
export interface Notice {
  kind: 'confirm' | 'notify' | 'question';
    /** kind question: the question the copies carry. */
  questionId?: string;
    /** sending, sent, unknown, failed, drafted: its attempts; posted: the talk thread; skipped, refused: not sent. */
  status: 'sending' | 'sent' | 'unknown' | 'failed' | 'drafted' | 'posted' | 'skipped' | 'refused';
    /** The rule that decided it, when it was decided. */
  ruleId?: string;
  sends?: SendEntry[];
}

const isOpen = (s: SendEntry): boolean => OPEN.includes(s.status);

/** When the action is due for its check: an unknown attempt in 30 s, an unanswered one in 2 min, else never. */
export function checkAtOf(entries: readonly SendEntry[], now: Date): Date | null {
  if (entries.some((s) => s.status === 'sending')) return new Date(now.getTime() + STALLED_CHECK_MS);
  if (entries.some((s) => s.status === 'unknown')) return new Date(now.getTime() + CHECK_AFTER_MS);
  return null;
}

/** A failed send's code for the model (§5.7): what went wrong, and that nothing was sent. */
export function failureOf(code: SendFailCode): { code: ToolErrorCode; message: string } {
  switch (code) {
    case 'rate-limited':
      return { code: 'rate-limited', message: 'WhatsApp is limiting sends right now; nothing was sent.' };
    case 'unknown-chat':
      return { code: 'unknown-chat', message: 'WhatsApp does not know that chat; nothing was sent.' };
    case 'unknown-message':
      return { code: 'unknown-message', message: 'That message is no longer within reach in the chat; nothing was sent.' };
    case 'invalid-input':
      return { code: 'invalid-input', message: 'WhatsApp would not take that message as it is; nothing was sent.' };
    default:
            // rejected, unavailable: OpenWA refused it or could not be asked.
      return { code: 'unavailable', message: 'WhatsApp could not take the message now; nothing was sent.' };
  }
}

/** One attempt's entry, updated with the adapter's answer. */
export function settleEntry(entry: SendEntry, r: SendResult): SendEntry {
  if (r.status === 'sent') return { ...entry, status: 'sent', key: r.key };
  if (r.status === 'failed') return { ...entry, status: 'failed', code: r.code };
  if (r.status === 'drafted') return { ...entry, status: 'drafted' };
  return { ...entry, status: 'unknown' };
}

export interface Overall {
  status: 'sent' | 'unknown' | 'drafted' | 'failed';
  keys: string[];
  /** The first failure's code, when nothing went out or may have. */
  code: SendFailCode | null;
}

/** The action's status from its attempts: sent if any went out, else unknown if any may have, else drafted if any was, else failed. */
export function overallOf(sends: readonly SendEntry[]): Overall {
  const keys = sends.filter((s) => s.status === 'sent' && typeof s.key === 'string').map((s) => s.key as string);
  if (keys.length) return { status: 'sent', keys, code: null };
  if (sends.some((s) => s.status === 'unknown' || s.status === 'sending')) return { status: 'unknown', keys, code: null };
  if (sends.some((s) => s.status === 'drafted')) return { status: 'drafted', keys, code: null };
  const first = sends.find((s) => s.status === 'failed');
  return { status: 'failed', keys, code: (first?.code as SendFailCode | undefined) ?? 'unavailable' };
}

// --- The sweep -------------------------------------------------------------------------------------

export interface SweepDeps {
  db: () => Db;
  openwa: OpenWa;
  /** OTTIS_OPENWA_MODE: in shadow nothing is read and an open attempt is closed as drafted. */
  mode: OpenWaMode;
  raise: RaiseAlert;
    /** The live directory, or null before the first load. */
  directory: () => unknown;
  now?: () => Date;
  everyMs?: number;
}

export interface SendSweep {
  /** One pass: the checks due now. Returns how many actions it checked. Never throws. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

interface DueAction {
  _id: unknown;
  eventId: string;
  tool?: string;
  checkAt: Date;
  sends?: SendEntry[];
  notices?: Notice[];
  sentAt?: unknown;
  shadow?: unknown;
}

/** The WhatsApp chat an attempt went to: a directory chat's, or the ref's under the action's event. */
async function waIdFor(db: Db, dir: SendDirectory | null, chatId: string, eventId: string): Promise<string | null> {
  if (chatId.startsWith('chat:')) {
    const chat = dir?.chat(chatId);
    return chat ? primaryWaId(chat) : null;
  }
  if (chatId.startsWith('ref:')) {
    const event = await db.collection<Record<string, unknown>>(EVENTS).findOne({ _id: eventId } as never, { projection: { seen: 1 } });
    if (!event) return null;
    return seenChats({ doc: event } as never).find((c) => c.ref === chatId)?.waId ?? null;
  }
  return null;
}

export function createSendSweep(deps: SweepDeps): SendSweep {
  const now = deps.now ?? (() => new Date());
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<number> | null = null;
  let logged = false;

    /** The open attempts of one list, each looked up once: found, not found, or unread. */
  async function resolve(db: Db, dir: SendDirectory | null, doc: DueAction, entries: readonly SendEntry[]): Promise<{ entries: SendEntry[]; unresolved: number }> {
    const out = entries.map((s) => ({ ...s }));
    const eventId = doc.eventId;
    let unresolved = 0;
    for (const [i, s] of out.entries()) {
      if (!isOpen(s)) continue;
      if (deps.mode === 'shadow' || doc.shadow === true) {
        out[i] = { ...s, status: 'drafted', checked: true };
        continue;
      }
      let found: string | null = null;
      let read = false;
      let maybe = false;
      try {
        const waId = await waIdFor(db, dir, s.chatId, eventId);
        if (waId) {
          const since = Math.floor(new Date(s.at).getTime() / 1000) - SKEW_S;
          const messages = await deps.openwa.messages(waId, { limit: CHECK_MESSAGES });
          read = true;
          const mine = messages.filter((m) => m.fromMe && (m.timestamp ?? 0) >= since);
          if (s.op === 'file') {
                        // Only one file that is the same is this one; two could be either: unknown.
            const same = mine.filter((m) => sameFile(m, s) === 'same');
            found = same.length === 1 ? (same[0] as WaMessage).key : null;
            maybe = found === null && (same.length > 1 || mine.some((m) => sameFile(m, s) === 'maybe'));
          } else found = mine.find((m) => bodyHash(m.body) === s.bodyHash && (s.op !== 'forward' || m.isForwarded))?.key ?? null;
        }
      } catch {
        read = false; // OpenWA could not be read: the outcome stays unknown, and a person looks
      }
      if (found) out[i] = { ...s, status: 'sent', key: found, checked: true };
      else {
        out[i] = read && !maybe ? { ...s, status: 'failed', code: 'not-found', checked: true } : { ...s, status: 'unknown', checked: true };
        unresolved += 1;
      }
    }
    return { entries: out, unresolved };
  }

  async function check(db: Db, doc: DueAction, at: Date): Promise<void> {
    const dir = (deps.directory() ?? null) as SendDirectory | null;
    const $set: Record<string, unknown> = { checkAt: null };
    let unresolved = 0;
    const sends = Array.isArray(doc.sends) ? doc.sends : [];
    if (sends.some(isOpen)) {
      const r = await resolve(db, dir, doc, sends);
      unresolved += r.unresolved;
      const o = overallOf(r.entries);
      const firstSent = r.entries.find((s) => s.status === 'sent');
      Object.assign($set, {
        sends: r.entries,
        status: o.status,
        ...(o.keys.length ? { sentKeys: o.keys, sentAt: doc.sentAt instanceof Date ? doc.sentAt : new Date(firstSent?.at ?? at) } : {}),
        ...(o.code ? { code: o.code } : {}),
      });
    }
    if (Array.isArray(doc.notices) && doc.notices.some((n) => (n.sends ?? []).some(isOpen))) {
      const notices: Notice[] = [];
      for (const n of doc.notices) {
        if (!(n.sends ?? []).some(isOpen)) {
          notices.push(n);
          continue;
        }
        const r = await resolve(db, dir, doc, n.sends ?? []);
        unresolved += r.unresolved;
        notices.push({ ...n, sends: r.entries, status: overallOf(r.entries).status });
      }
      $set.notices = notices;
    }
    await db.collection(ACTIONS).updateOne({ _id: doc._id } as never, { $set });
    if (unresolved > 0) await deps.raise('tools.send-unknown', { kind: doc.tool === 'relay' ? 'relay' : 'send_message', count: unresolved });
  }

  async function pass(): Promise<number> {
    const db = deps.db();
    const at = now();
    const due = (await db
      .collection(ACTIONS)
      .find({ checkAt: { $lte: at }, $or: [{ 'sends.status': { $in: OPEN } }, { 'notices.sends.status': { $in: OPEN } }] }, { projection: { _id: 1, eventId: 1, tool: 1, checkAt: 1, sends: 1, notices: 1, sentAt: 1, shadow: 1 } })
      .limit(SWEEP_BATCH)
      .toArray()) as unknown as DueAction[];
    let checked = 0;
    for (const doc of due) {
            // Taken once, on a lease: whoever moves checkAt first checks it; a check that never writes is due again.
      const took = await db.collection(ACTIONS).updateOne({ _id: doc._id, checkAt: doc.checkAt } as never, { $set: { checkAt: new Date(at.getTime() + CHECK_LEASE_MS), checkedAt: at } });
      if (took.modifiedCount !== 1) continue;
      try {
        await check(db, doc, at);
      } catch (err) {
                // The database failed mid-check: put it back for a later pass.
        await db
          .collection(ACTIONS)
          .updateOne({ _id: doc._id } as never, { $set: { checkAt: doc.checkAt } })
          .catch(() => undefined);
        throw err;
      }
      checked += 1;
    }
    return checked;
  }

  async function runOnce(): Promise<number> {
    if (running) return running;
    running = pass()
      .then((n) => {
        logged = false;
        return n;
      })
      .catch(async (err: unknown) => {
        if (!logged) console.error(`ottis-tools: the unknown-send check failed (${err instanceof Error ? err.name : 'unknown'})`);
        logged = true;
        await deps.raise('tools.send-unknown', { kind: 'check', count: 1 }).catch(() => false);
        return 0;
      })
      .finally(() => {
        running = null;
      });
    return running;
  }

  return {
    runOnce,
    start() {
      if (timer) return;
      timer = setInterval(() => void runOnce(), deps.everyMs ?? SWEEP_MS);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
  };
}
