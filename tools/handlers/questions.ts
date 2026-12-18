// Questions to the owner (docs/phase-2b.md §6.2, §5.3): ids, refs and stored shape (ottistools_questions), how a
// reply names one (a ref at the start, a bare yes), and the target of the question an event answers. A leaf:
// asking is in ask.ts, matching in match.ts, expiry in expiry.ts.
// status: sending -> open (24 h) -> expired; failed or refused are taken over by the same ask. origin: ask,
// action (a code-built question about one asked action) or session. The id is derived from event and origin,
// so a repeat finds the first.
// The target: an answer that named the question itself (a quote or its ref) lets one send go to its chat,
// once; a rule-3 link is context, never a recipient. The send uses it up only once the action is allowed or
// asked, so a later refusal leaves it for the next try.
import { randomInt } from 'node:crypto';
import type { Db } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import { idForms } from '../events/carlos.ts';
import type { ClaimKey } from '../events/claims.ts';
import { ACTIONS, QUESTIONS } from '../events/model.ts';
import type { KnownEvent } from '../events/model.ts';
import { sha256 } from './content.ts';

export { QUESTIONS };
/** Panel approvals (§7). */
export const APPROVALS: string = list.tools.approvals;

/** A question stays open this long (§6.2). */
export const QUESTION_OPEN_MS = 24 * 60 * 60 * 1000;
/** Rule 3: the owner's next message within this long after the question went out. */
export const NEXT_MESSAGE_MS = 30 * 60 * 1000;
/** The toolUseId of the row that keeps an answer's match and its replies (never a tool_use id: it holds a colon). */
export const ANSWER_ROW = 'code:answer';
/** The toolUseId of the row that keeps a session question's copies. */
export const QUESTION_ROW = 'code:question';

export type QuestionOrigin = 'ask' | 'session' | 'action';
export type QuestionStatus = 'sending' | 'open' | 'failed' | 'refused' | 'expired';

export interface QuestionDoc {
  _id: string;
  ref: string;
  status: QuestionStatus;
  at: Date;
  eventId: string;
  origin: QuestionOrigin;
    /** The question as asked: the model's, the session's, or the code's line. */
  question: string;
  options?: string[];
  targetChatId: string | null;
  record: ClaimKey;
  sessionId?: string;
  action?: ClaimKey;
  channel?: 'whatsapp' | 'panel';
  sentKeys: string[];
  sentAt?: Date;
  recheck?: boolean;
  answeredAt?: Date;
  answeredBy?: string;
  code?: string;
    /** Made in shadow mode (shadow.ts). */
  shadow?: true;
    /** Its copies were drafted, never sent (shadow mode): Carlos never saw it. */
  drafted?: boolean;
}

/** q:<20 hex>, from the event and what asks under it. */
export function questionIdFor(eventId: string, origin: QuestionOrigin, toolUseId?: string): string {
  return `q:${sha256(`${eventId}\n${origin}${origin === 'action' ? `\n${toolUseId ?? ''}` : ''}`).slice(0, 20)}`;
}

// Consonants only, four different ones: a ref is never a word nor a sound, so a reply that merely starts with one is not an answer.
const REF_LETTERS = 'BCDFGHJKLMNPQRSTVWXZ';

export function newRef(): string {
  const letters = [...REF_LETTERS];
  let ref = '';
  for (let i = 0; i < 4; i++) ref += letters.splice(randomInt(letters.length), 1)[0];
  return ref;
}

const isRef = (s: string): boolean => s.length === 4 && [...s].every((c) => REF_LETTERS.includes(c)) && new Set(s).size === 4;

// "KTRW ...", "Q-KTRW ...", "[Q-KTRW] ...", any case; the ref must end there.
const LEADING_REF = /^\s*(?:\[\s*)?(?:q\s*-\s*)?([a-z]{4})(?![\p{L}\p{N}])\]?[\s:,.;!\-–—]*/iu;

/** The ref a text starts with, upper-cased, or null. */
export function refAtStart(text: string): string | null {
  const m = LEADING_REF.exec(text);
  const ref = m?.[1]?.toUpperCase();
  return ref && isRef(ref) ? ref : null;
}

/** The text without this question's ref at its start (what a yes is read from). */
export function withoutRef(text: string, ref: string): string {
  const m = LEADING_REF.exec(text);
  return m && m[1]?.toUpperCase() === ref ? text.slice(m[0].length) : text;
}

const YES = new Set(['yes', 'y', 'sí', 'si', 'ok', 'dale', '1']);
const NO = new Set(['no', 'n', 'nope', 'nah', '0']);

const TRAILING = /[\s.!?¡¿,;:…"'“”«»]/u;

/** The text as a bare answer is read: case and the punctuation around it ignored. */
function bare(text: string): string {
  const s = text
    .normalize('NFC')
    .toLowerCase()
    .replace(/^[\s¡¿"'“”«»]+/u, '');
  let end = s.length;
  while (end > 0 && TRAILING.test(s[end - 1] as string)) end--;
  return s.slice(0, end);
}

/** A bare yes (§6.2): yes, y, sí, si, ok, dale, 1; case and end punctuation ignored. */
export function isBareYes(text: string): boolean {
  return YES.has(bare(text));
}

/** A bare no (§6.2): no, n, nope, nah, 0. It ends a session's post only. */
export function isBareNo(text: string): boolean {
  return NO.has(bare(text));
}

// --- The target ------------------------------------------------------------------------------------

export interface QuestionTarget {
  questionId: string;
  chatId: string;
}

/** The chat the question this event answers would send to, while unused and the question open; null otherwise. */
export async function questionTargetOf(db: Db, event: KnownEvent): Promise<QuestionTarget | null> {
  const questionId = event.doc.links?.questionId;
  if (typeof questionId !== 'string') return null;
  const row = await db.collection<Record<string, unknown>>(ACTIONS).findOne({ eventId: event.id, toolUseId: ANSWER_ROW }, { projection: { questionId: 1, by: 1 } });
  if (row?.questionId !== questionId || (row.by !== 'quote' && row.by !== 'ref')) return null;
  const q = await db.collection<Record<string, unknown>>(QUESTIONS).findOne({ _id: { $in: idForms(questionId) }, status: 'open' } as never, { projection: { targetChatId: 1, targetUsedBy: 1 } });
  return q && typeof q.targetChatId === 'string' && q.targetUsedBy === undefined ? { questionId, chatId: q.targetChatId } : null;
}

/** Uses the target up for this action. False when another action took it first. */
export async function useQuestionTarget(db: Db, questionId: string, by: ClaimKey, at: Date): Promise<boolean> {
  const used = await db
    .collection<Record<string, unknown>>(QUESTIONS)
    .updateOne({ _id: { $in: idForms(questionId) }, targetUsedBy: { $exists: false } } as never, { $set: { targetUsedBy: { eventId: by.eventId, toolUseId: by.toolUseId }, targetUsedAt: at } });
  return used.modifiedCount === 1;
}

/** Gives the target back when the action that used it did nothing after all. */
export async function releaseQuestionTarget(db: Db, questionId: string, by: ClaimKey): Promise<void> {
  await db
    .collection<Record<string, unknown>>(QUESTIONS)
    .updateOne({ _id: { $in: idForms(questionId) }, 'targetUsedBy.eventId': by.eventId, 'targetUsedBy.toolUseId': by.toolUseId } as never, { $unset: { targetUsedBy: '', targetUsedAt: '' } });
}
