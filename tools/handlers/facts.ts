// The facts code computes for sendRequest and relayRequest (docs/phase-2b.md §4.3), the identity a send
// acts as, and the directory as the sends read it. Each fact is read fresh per call; a fact that cannot
// be read fails the call before anything is sent.
import type { Db } from 'mongodb';
import panelList from 'ottis/db/panel-collections.json' with { type: 'json' };
import { resolveActor } from 'ottis/rules';
import { RATE_COLLECTION } from '../ratelimit.ts';
import type { Actor } from '../events/actor.ts';
import { carlosUserId, idForms } from '../events/carlos.ts';
import { EVENTS, MAX_FUTURE_MS, timeZoneOf } from '../events/model.ts';
import type { Directory, KnownDoc, KnownEvent } from '../events/model.ts';
import { asWaRaw } from '../events/raw.ts';

export const PRESENCE: string = panelList.panel.presence;
/** A presence ping, and a session's inbox read, count for 10 minutes (§7, §4.3). */
export const ACTIVE_MS = 10 * 60 * 1000;

// --- The directory, as the sends read it (rules/directory.js) -------------------------------------

export interface SendChat {
  _id: string;
  name: string;
  type: 'group' | 'dm';
  waIds: string[];
  personId?: string;
  monitoring: { mode: string; watchOnly?: boolean; grantId?: string };
  replyPolicy?: string;
  noLeak?: boolean;
  signature?: string;
}
export interface SendPerson {
  _id: string;
  name?: string;
  waIds: string[];
  trust: string;
  excluded?: boolean;
  doNotContact?: boolean;
}
export interface SendSession {
  _id: string;
  name: string;
  aliases?: string[];
  kind?: string;
}
export interface SendRoute {
  _id: string;
  chatId: string;
  sessionId: string;
  direction: 'in' | 'out' | 'both';
  notifyCarlos?: boolean;
  signature?: string;
  status: string;
}
export interface SendDirectory extends Directory {
  carlos: SendPerson | null;
  chats: readonly SendChat[];
  persons: readonly SendPerson[];
  sessions: readonly SendSession[];
  chat(id: unknown): SendChat | null;
  chatByWaId(id: unknown): SendChat | null;
  person(id: unknown): SendPerson | null;
  personByWaId(id: unknown): SendPerson | null;
  session(id: unknown): SendSession | null;
  route(id: unknown): SendRoute | null;
  activeRoute(chatId: string, sessionId: string, now: string): SendRoute | null;
}

/** The owner's own chats (mode carlos: one per number), in id order. */
export const carlosChats = (dir: SendDirectory): SendChat[] =>
  dir.chats.filter((c) => c.monitoring?.mode === 'carlos' && c.waIds.length > 0).sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));

/** A chat's primary WhatsApp id (the first of waIds). */
export const primaryWaId = (chat: SendChat): string | null => chat.waIds[0] ?? null;

// --- Identities (§4.3) -----------------------------------------------------------------------------

/** What resolveActor takes (rules/trust.js). */
export type Identity = Record<string, unknown> & { channel: string };

/** Ottis's own session (§4.3). Throws when the settings do not name it. */
export function ottisIdentity(dir: SendDirectory): Identity {
  const sessionId = dir.settings?.ottis?.sessionId;
  if (typeof sessionId !== 'string') throw new TypeError('settings.ottis.sessionId is missing');
  return { channel: 'system', sessionId };
}

/** The identity of the event's actor, from its stored raw. Must equal ctx.event.actor; any difference throws. */
export function eventIdentity(event: KnownEvent, dir: SendDirectory): Identity {
  const doc: KnownDoc = event.doc;
  const raw = doc.raw;
  let identity: Identity;
  switch (doc.kind) {
    case 'wa-message': {
      const wa = asWaRaw(raw);
      if (!wa) throw new TypeError('the event has no usable raw');
      identity = { channel: 'whatsapp', waId: wa.sender, forwarded: wa.isForwarded !== false };
      break;
    }
    case 'carlos-session':
      identity = { channel: 'session' };
      break;
    case 'session-request': {
      const s = typeof raw.sessionId === 'string' ? dir.session(raw.sessionId) : null;
      identity = { channel: 'a2a', name: s?.name };
      break;
    }
    case 'reminder':
    case 'schedule':
      identity = ottisIdentity(dir);
      break;
    default:
      throw new TypeError('unknown event kind');
  }
  const again = resolveActor(identity, dir) as Actor;
  if (again.trust !== event.actor.trust || (again.id ?? null) !== (event.actor.id ?? null) || again.kind !== event.actor.kind) throw new TypeError('the identity does not match the event actor');
  return identity;
}

/** The text the owner wrote under the owner's own event: the WhatsApp text, or the talk line. */
export function carlosText(doc: KnownDoc): string {
  const raw = doc.raw;
  if (doc.kind === 'wa-message') return typeof raw.body === 'string' ? raw.body : '';
  if (doc.kind === 'carlos-session') return typeof raw.text === 'string' ? raw.text : '';
  return '';
}

// --- Facts read from Mongo -------------------------------------------------------------------------

/** carlosActiveInSession (§7): the owner's newest presence ping is under 10 minutes old and newer than the owner's newest WhatsApp event. */
export async function carlosActiveInSession(db: Db, now: Date): Promise<boolean> {
  const userId = await carlosUserId(db, now);
  if (!userId) return false;
  const ids = idForms(userId);
  const [ping] = await db
    .collection<Record<string, unknown>>(PRESENCE)
    .find({ $or: [{ _id: { $in: ids } }, { userId: { $in: ids } }] } as never, { projection: { at: 1 } })
    .sort({ at: -1 })
    .limit(1)
    .toArray();
  const at = ping?.at;
  if (!(at instanceof Date) || Number.isNaN(at.getTime())) return false;
  const age = now.getTime() - at.getTime();
  if (age >= ACTIVE_MS || age < -MAX_FUTURE_MS) return false;
  const [lastWa] = await db.collection<Record<string, unknown>>(EVENTS).find({ 'actor.trust': 'carlos-whatsapp' }, { projection: { at: 1 } }).sort({ at: -1 }).limit(1).toArray();
  const waAt = lastWa?.at;
  return !(waAt instanceof Date) || at.getTime() > waAt.getTime();
}

const inboxMarker = (sessionId: string) => `inbox-read:${sessionId}`;

/** The session read its inbox now (what `online` reads). */
export async function markInboxRead(db: Db, sessionId: string, now: Date): Promise<void> {
  await db.collection<{ _id: string; at: Date }>(RATE_COLLECTION).updateOne({ _id: inboxMarker(sessionId) }, { $set: { at: now } }, { upsert: true });
}

/** A session's `online`: it read its inbox in the last 10 minutes. */
export async function sessionOnline(db: Db, sessionId: string, now: Date): Promise<boolean> {
  const doc = await db.collection<{ _id: string; at?: unknown }>(RATE_COLLECTION).findOne({ _id: inboxMarker(sessionId) }, { projection: { at: 1 } });
  const at = doc?.at;
  if (!(at instanceof Date)) return false;
  const age = now.getTime() - at.getTime();
  return age < ACTIVE_MS && age >= -MAX_FUTURE_MS;
}

// --- Local time ------------------------------------------------------------------------------------

function offsetMs(at: Date, timeZone: string): number {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const p = Object.fromEntries(fmt.formatToParts(at).map((x) => [x.type, x.value]));
  const wall = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second));
  return wall - (at.getTime() - at.getMilliseconds());
}

/** The next `HH:MM` in the settings' time zone strictly after `now` (a hold's `until`, §5.5). Null for another shape. */
export function nextLocal(now: Date, hhmm: string, dir: SendDirectory): Date | null {
  const m = /^([01][0-9]|2[0-3]):([0-5][0-9])$/.exec(hhmm);
  if (!m) return null;
  const tz = timeZoneOf(dir);
  const local = new Date(now.getTime() + offsetMs(now, tz));
  let wall = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), Number(m[1]), Number(m[2]));
  let at = wall - offsetMs(new Date(wall - offsetMs(now, tz)), tz);
  if (at <= now.getTime()) {
    wall += 24 * 60 * 60 * 1000;
    at = wall - offsetMs(new Date(wall - offsetMs(now, tz)), tz);
  }
  return new Date(at);
}
