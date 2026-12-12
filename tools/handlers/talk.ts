// Lines the tools write to the panel's talk thread (docs/phase-2b.md §7). Each line's userId is
// TOOLS_TALK_AUTHOR (tools/events/model.ts), so the talk poll never reads one and none can pass for an owner line.
import type { Db } from 'mongodb';
import { TALK, TOOLS_TALK_AUTHOR } from '../events/model.ts';

/** The talk validator's cap on a line's text (migration 0007). */
export const MAX_TALK_TEXT = 4000;

export type TalkKind = 'reply' | 'tell-in-session' | 'notice';

/** Writes one line to the talk thread under the event, cut to the validator's cap with a marker. */
export async function postTalk(db: Db, line: { eventId: string; kind: TalkKind; text: string; at: Date }): Promise<void> {
  const cut = ' […cut]';
  const text = line.text.length > MAX_TALK_TEXT ? `${line.text.slice(0, MAX_TALK_TEXT - cut.length)}${cut}` : line.text;
  await db.collection(TALK).insertOne({ at: line.at, userId: TOOLS_TALK_AUTHOR, kind: line.kind, text, eventId: line.eventId });
}
