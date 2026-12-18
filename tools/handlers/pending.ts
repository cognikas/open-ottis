// add_pending and update_pending (docs/phase-2b.md §5.6 rows 8 and 9, §10). No engine request: the guard is
// here. add_pending only under a wa-message from someone other than the owner; the chat and person come from
// the stored event, never the input; `reason_quote` must be a verbatim substring of that person's message.
// update_pending: a reason under a wa-message in the item's chat (same quote check); a close only under the
// owner's events. Both at once is refused. Results carry our ids only (pend:...). An item added in shadow mode is
// stamped (shadow.ts); one joined outside shadow with the same summary loses its stamp.
import { randomBytes } from 'node:crypto';
import type { Collection } from 'mongodb';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import type { HandlerContext, HandlerOutcome, ToolHandlers } from '../call.ts';
import { toolError, toolOk } from '../errors.ts';
import { isCarlosTrust } from '../events/actor.ts';
import { DAY_MS } from '../events/model.ts';
import type { Directory, KnownDoc } from '../events/model.ts';
import { asWaRaw } from '../events/raw.ts';
import type { HandlerDeps } from './index.ts';
import { shadowBarred, shadowStamp } from './shadow.ts';

export const PENDING: string = list.tools.pending;
/** A closed item is kept this long (§10). */
export const CLOSED_KEEP_MS = 90 * DAY_MS;

/** NFC and whitespace folding, nothing else: the only slack a "verbatim" quote gets. */
export const fold = (s: string): string => s.normalize('NFC').replace(/\s+/g, ' ').trim();

/** The texts of the person's message under this event: the raw body and the text the model saw. Never the quoted message. */
function messageTexts(doc: KnownDoc): string[] {
  if (doc.kind !== 'wa-message') return [];
  const out: string[] = [];
  const raw = asWaRaw(doc.raw);
  if (raw) out.push(raw.body);
  const seen = doc.view?.message?.text;
  if (typeof seen === 'string') out.push(seen);
  return out;
}

/** True when `quote` is, after folding, a substring of the person's message under this event. */
export function checkQuote(doc: KnownDoc, quote: unknown): quote is string {
  if (typeof quote !== 'string') return false;
  const q = fold(quote);
  return q.length > 0 && messageTexts(doc).some((t) => fold(t).includes(q));
}

/** An item holds at most this many reasons. */
export const MAX_REASONS = 20;
type Items = Collection<Record<string, unknown>>;

/** Joins a reason to an open item and says what is true after. */
async function joinReason(items: Items, id: unknown, quote: string): Promise<'updated' | 'closed' | 'full'> {
  const item = await items.findOne({ _id: id } as never);
  if (!item || item.status !== 'open') return 'closed';
  const reasons = Array.isArray(item.reasons) ? (item.reasons as string[]) : [];
  if (reasons.some((r) => fold(r) === fold(quote))) return 'updated';
  if (reasons.length >= MAX_REASONS) return 'full';
  const r = await items.updateOne({ _id: id, status: 'open', [`reasons.${MAX_REASONS - 1}`]: { $exists: false } } as never, { $push: { reasons: quote } } as never);
  if (r.modifiedCount === 1) return 'updated';
  const again = await items.findOne({ _id: id } as never);
  return !again || again.status !== 'open' ? 'closed' : 'full';
}

const JOIN_REFUSED = {
  closed: 'That pending item was closed meanwhile; nothing was done.',
  full: 'That pending item already holds 20 reasons; nothing was done.',
} as const;

const newId = (): string => `pend:${randomBytes(9).toString('base64url')}`;
const isDup = (err: unknown): boolean => (err as { code?: unknown }).code === 11000;

const NOT_A_QUOTE = 'That quote is not in the message under this event; copy the person’s words exactly. Nothing was done.';

/** The person of the event, as our id: only a directory person, never a WhatsApp id. */
function personOf(ctx: HandlerContext): string | null {
  const id = ctx.event.actor.id;
  return typeof id === 'string' && id.startsWith('person:') ? id : null;
}

const directoryOf = (ctx: HandlerContext): Directory | null => (ctx.policy?.directory as Directory | undefined) ?? null;

export function pendingHandlers(deps: HandlerDeps): ToolHandlers {
  return {
    add_pending: (ctx) => addPending(deps, ctx),
    update_pending: (ctx) => updatePending(deps, ctx),
  };
}

async function addPending(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const { event } = ctx;
  const dir = directoryOf(ctx);
  const chatId = event.doc.chatId;
  if (event.doc.kind !== 'wa-message' || isCarlosTrust(String(event.actor.trust)) || event.actor.excluded === true || typeof chatId !== 'string' || !dir?.chat(chatId)) {
    return { result: toolError('not-allowed', 'A pending item is only added under a message from someone other than Carlos, in a known chat; nothing was done.') };
  }
  const summary = String(ctx.input.summary);
  const quote = ctx.input.reason_quote;
  if (!checkQuote(event.doc, quote)) return { result: toolError('invalid-input', NOT_A_QUOTE), audit: { targetChatId: chatId } };

  const personId = personOf(ctx);
  const items = deps.db().collection<Record<string, unknown>>(PENDING);
  const summaryKey = fold(summary).toLowerCase();
  const same = { status: 'open', chatId, summaryKey, personId: personId ?? { $exists: false } };
  const audit = { targetChatId: chatId };

  const addReason = async (item: Record<string, unknown>): Promise<HandlerOutcome> => {
    const r = await joinReason(items, item._id, quote);
    if (r !== 'updated') return { result: toolError('not-allowed', JOIN_REFUSED[r]), audit };
    return { result: toolOk({ status: 'updated', pending_id: item._id }), audit };
  };

    // Added in shadow and joined in another mode: this call wrote the same summary, so the item is this mode's now.
  const join = async (item: Record<string, unknown>): Promise<HandlerOutcome> => {
    if (shadowBarred(deps.mode, item)) await items.updateOne({ _id: item._id, status: 'open' } as never, { $unset: { shadow: '' } } as never);
    return addReason(item);
  };

  const open = await items.findOne(same as never);
  if (open) return join(open);
  const doc = { _id: newId(), chatId, ...(personId ? { personId } : {}), eventId: event.id, summary, summaryKey, reasons: [quote], status: 'open', at: ctx.now, ...shadowStamp(deps.mode) };
  try {
    await items.insertOne(doc as never);
  } catch (err) {
    if (!isDup(err)) throw err;
    const again = await items.findOne(same as never);
    if (again) return join(again);
    throw err;
  }
  return { result: toolOk({ status: 'added', pending_id: doc._id }), audit };
}

async function updatePending(deps: HandlerDeps, ctx: HandlerContext): Promise<HandlerOutcome> {
  const { event } = ctx;
  const items = deps.db().collection<Record<string, unknown>>(PENDING);
  const id = String(ctx.input.pending_id);
  const quote = ctx.input.reason_quote;
  const because = ctx.input.closed_because;
  const wantsReason = quote !== undefined;
  const wantsClose = because !== undefined;
  if (wantsReason && wantsClose) {
    return { result: toolError('not-allowed', 'A reason comes from the person’s message and a close from Carlos’s: do one per call; nothing was done.') };
  }
  const item = await items.findOne({ _id: id, status: 'open' } as never);
  if (!item) return { result: toolError('not-allowed', 'That pending item is not open; nothing was done.') };
  const audit = { targetChatId: typeof item.chatId === 'string' ? item.chatId : null };

  if (wantsClose) {
    if (!isCarlosTrust(String(event.actor.trust))) return { result: toolError('not-allowed', 'Only Carlos’s own events close a pending item; nothing was done.'), audit };
    const closedBy = { eventId: event.id, trust: String(event.actor.trust), ...(typeof event.actor.id === 'string' ? { id: event.actor.id } : {}) };
    const r = await items.updateOne({ _id: id, status: 'open' } as never, {
      $set: { status: 'closed', closedBecause: because, closedBy, closedAt: ctx.now, expiresAt: new Date(ctx.now.getTime() + CLOSED_KEEP_MS) },
    } as never);
    if (r.modifiedCount !== 1) return { result: toolError('not-allowed', 'That pending item is not open; nothing was done.'), audit };
    return { result: toolOk({ status: 'closed', pending_id: id }), audit };
  }

  // A reason: the person's own message, in the item's own chat.
  if (event.doc.kind !== 'wa-message' || isCarlosTrust(String(event.actor.trust)) || event.doc.chatId !== item.chatId) {
    return { result: toolError('not-allowed', 'A reason is added under a message from someone other than Carlos, in the item’s own chat; nothing was done.'), audit };
  }
  if (!checkQuote(event.doc, quote)) return { result: toolError('invalid-input', NOT_A_QUOTE), audit };
  const r = await joinReason(items, id, quote);
  if (r !== 'updated') return { result: toolError('not-allowed', JOIN_REFUSED[r]), audit };
  return { result: toolOk({ status: 'updated', pending_id: id }), audit };
}
