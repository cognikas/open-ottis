// Ottis's own messages that carry a session's words (docs/phase-2b.md §6.1): a quote or get_history of one would hand the model the session's text, so it is shown as SESSION_TEXT_SHOWN.
// Found by message keys from the tools' records (session questions, posts, notices on their actions); answers_question is still given.
import type { Db } from 'mongodb';
import { ACTIONS, QUESTIONS } from '../events/model.ts';

/** What the model is shown in place of such a message's text. */
export const SESSION_TEXT_SHOWN = "[Ottis's message with a session's text, not shown]";

type Doc = Record<string, unknown>;
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : []);

/** The keys among `keys` of Ottis's messages that carry a session's words. Throws what the database threw. */
export async function sessionTextKeys(db: Db, keys: readonly unknown[]): Promise<Set<string>> {
  const want = [...new Set(keys.filter((k): k is string => typeof k === 'string' && k.length > 0 && k.length <= 200))];
  const found = new Set<string>();
  if (want.length === 0) return found;
  const [questions, actions] = await Promise.all([
    db
      .collection<Doc>(QUESTIONS)
      .find({ sessionId: { $exists: true }, sentKeys: { $in: want } } as never, { projection: { sentKeys: 1 } })
      .toArray(),
    db
      .collection<Doc>(ACTIONS)
      .find({ sessionId: { $exists: true }, $or: [{ sentKeys: { $in: want } }, { 'notices.sends.key': { $in: want } }] } as never, { projection: { sentKeys: 1, 'notices.sends.key': 1 } })
      .toArray(),
  ]);
  const wanted = new Set(want);
  const keep = (k: string): void => void (wanted.has(k) && found.add(k));
  for (const q of questions) strings(q.sentKeys).forEach(keep);
  for (const a of actions) {
    strings(a.sentKeys).forEach(keep);
    const notices = Array.isArray(a.notices) ? (a.notices as Doc[]) : [];
    for (const n of notices) for (const s of Array.isArray(n?.sends) ? (n.sends as Doc[]) : []) if (typeof s?.key === 'string') keep(s.key);
  }
  return found;
}
