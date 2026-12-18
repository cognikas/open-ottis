// set_reminder and cancel_reminder (docs/phase-2b.md §5.6 rows 10 and 11, §10). No engine request: a reminder
// becomes an event later (tools/scheduler.ts). One scheduled reminder per chat and topic (same topic replaces
// in place); at most 3 per chat and 20 in all; a due time in quiet hours moves to the next 08:00 local and
// must be ahead, within 30 days. The model gets the rem: id and due time only. A reminder set in shadow mode is
// stamped (shadow.ts); a replacement takes the stamp of the mode it is set in.
import { randomBytes } from 'node:crypto';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import type { HandlerContext, HandlerOutcome, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import { isCarlosTrust } from '../events/actor.ts';
import { DAY_MS, timeZoneOf } from '../events/model.ts';
import { carlosChats, nextLocal } from './facts.ts';
import type { SendDirectory } from './facts.ts';
import { eventChat, isExcludedChat } from './ids.ts';
import type { HandlerDeps } from './index.ts';
import { fold } from './pending.ts';
import { shadowStamp } from './shadow.ts';

export const REMINDERS: string = list.tools.reminders;
/** A due time at most this far ahead. */
export const MAX_AHEAD_MS = 30 * DAY_MS;
/** A reminder still scheduled this long after its due time expires (§10). */
export const STALE_MS = 7 * DAY_MS;
/** Fired, cancelled and expired reminders are kept this long. */
export const KEEP_MS = 30 * DAY_MS;
export const MAX_PER_CHAT = 3;
export const MAX_TOTAL = 20;
/** Quiet hours, local: from QUIET_FROM (inclusive) to QUIET_UNTIL (exclusive) the next morning. */
const QUIET_FROM = 22;
const QUIET_UNTIL = 8;
export const MORNING = '08:00';

/** The hour of day (0 to 23) at `at` in the zone. */
function hourIn(at: Date, timeZone: string): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', hourCycle: 'h23' }).formatToParts(at).find((p) => p.type === 'hour')?.value;
  return Number(h);
}

/** True inside 22:00 to 08:00 local: a reminder never fires then. */
export function inQuietHours(at: Date, dir: SendDirectory): boolean {
  const h = hourIn(at, timeZoneOf(dir));
  return h >= QUIET_FROM || h < QUIET_UNTIL;
}

/** `due`, or the next 08:00 local when it falls in quiet hours. */
export function outOfQuietHours(due: Date, dir: SendDirectory): Date {
  return inQuietHours(due, dir) ? (nextLocal(due, MORNING, dir) ?? due) : due;
}

const newId = (): string => `rem:${randomBytes(9).toString('base64url')}`;
const isDup = (err: unknown): boolean => (err as { code?: unknown }).code === 11000;
const directoryOf = (ctx: HandlerContext): SendDirectory | null => (ctx.policy?.directory as SendDirectory | undefined) ?? null;

export function reminderHandlers(deps: HandlerDeps): ToolHandlers {
  return {
    set_reminder: (ctx) => setReminder(deps, ctx),
    cancel_reminder: (ctx) => cancelReminder(deps, ctx),
  };
}

/** The chat a reminder set under this event goes to, or null: its own chat, else the owner's main chat. */
function targetChat(ctx: HandlerContext, dir: SendDirectory): string | null {
  const own = eventChat(ctx.event, dir);
  if (own) return isExcludedChat(dir, own) ? null : (own.chat?._id ?? null);
  if (ctx.event.doc.chatId == null && isCarlosTrust(String(ctx.event.actor.trust))) return carlosChats(dir)[0]?._id ?? null;
  return null;
}

async function setReminder(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const dir = directoryOf(ctx);
    // A reminder's own note cannot re-arm itself.
  if (ctx.event.doc.kind === 'reminder') return { result: toolError('not-allowed', 'A reminder cannot set another reminder; nothing was done.') };
  const chatId = dir ? targetChat(ctx, dir) : null;
  if (!dir || !chatId) return { result: toolError('not-allowed', 'A reminder needs a chat to follow up in: this event has none; nothing was done.') };
  const audit = { targetChatId: chatId };
  const asked = new Date(String(ctx.input.due_at));
  if (Number.isNaN(asked.getTime()) || asked.getTime() <= ctx.now.getTime()) return { result: toolError('invalid-input', 'due_at must be a time ahead of now.'), audit };
  if (asked.getTime() > ctx.now.getTime() + MAX_AHEAD_MS) return { result: toolError('invalid-input', 'due_at must be within 30 days.'), audit };
  const dueAt = outOfQuietHours(asked, dir);
  const moved = dueAt.getTime() !== asked.getTime();
  const topic = fold(String(ctx.input.topic)).toLowerCase();
  const note = String(ctx.input.note);
  const setUnder = { eventId: ctx.event.id, addressed: ctx.event.doc.addressed === true };
  const keep = { dueAt, note, setUnder, expiresAt: new Date(dueAt.getTime() + STALE_MS + KEEP_MS) };
  const stamp = shadowStamp(deps.mode);
  const reminders = deps.db().collection<Record<string, unknown>>(REMINDERS);
  const done = (id: unknown): HandlerOutcome => ({ result: toolOk({ status: 'set', reminder_id: id, due_at: dueAt.toISOString(), moved }), audit });

    // The same topic in the same chat replaces the old one, in place.
  const replace = async (): Promise<unknown> => {
    const old = await reminders.findOne({ chatId, topic, status: 'scheduled' } as never);
    if (!old) return null;
    const r = await reminders.updateOne({ _id: old._id, status: 'scheduled' } as never, (stamp.shadow ? { $set: { ...keep, ...stamp } } : { $set: keep, $unset: { shadow: '' } }) as never);
    return r.modifiedCount === 1 ? old._id : null;
  };
  const replaced = await replace();
  if (replaced) return done(replaced);

  if ((await reminders.countDocuments({ chatId, status: 'scheduled' } as never)) >= MAX_PER_CHAT) {
    return { result: toolError('cap-reached', 'This chat already has 3 scheduled reminders; cancel one first. Nothing was done.', 'cancel_reminder'), audit };
  }
  if ((await reminders.countDocuments({ status: 'scheduled' } as never)) >= MAX_TOTAL) {
    return { result: toolError('cap-reached', 'There are already 20 scheduled reminders; nothing was done.'), audit };
  }
  const doc = { _id: newId(), chatId, topic, status: 'scheduled', ...keep, ...stamp };
  try {
    await reminders.insertOne(doc as never);
  } catch (err) {
    if (!isDup(err)) throw err;
        // Another call set this topic first: this one replaces it.
    const again = await replace();
    if (!again) throw err;
    return done(again);
  }
  return done(doc._id);
}

async function cancelReminder(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const dir = directoryOf(ctx);
  const id = String(ctx.input.reminder_id);
  const reminders = deps.db().collection<Record<string, unknown>>(REMINDERS);
  const item = await reminders.findOne({ _id: id, status: 'scheduled' } as never);
  if (!item) return { result: toolError('not-allowed', 'That reminder is not scheduled; nothing was done.') };
  const audit = { targetChatId: typeof item.chatId === 'string' ? item.chatId : null };
  const own = dir ? targetChat(ctx, dir) : null;
    // Another chat's id answers exactly like an unknown one.
  if (!isCarlosTrust(String(ctx.event.actor.trust)) && (own === null || own !== item.chatId)) return { result: toolError('not-allowed', 'That reminder is not scheduled; nothing was done.') };
  const r = await reminders.updateOne({ _id: id, status: 'scheduled' } as never, {
    $set: { status: 'cancelled', cancelledAt: ctx.now, expiresAt: new Date(ctx.now.getTime() + KEEP_MS) },
  } as never);
  if (r.modifiedCount !== 1) return { result: toolError('not-allowed', 'That reminder is not scheduled; nothing was done.'), audit };
  return { result: toolOk({ status: 'cancelled', reminder_id: id }), audit };
}
