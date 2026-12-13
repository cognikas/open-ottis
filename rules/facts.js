// Shared pieces of the request builders (gate and routing): time, chat and person facts, grants.
import { isGrantActive, toMs } from './directory.js';
import { ISO_RE } from './schemas.js';

const DEFAULT_TZ = 'Etc/UTC';

/** The request's context.now: an ISO-8601 UTC string (a Date is converted). */
export function isoNow(now) {
  if (now instanceof Date) return new Date(toMs(now)).toISOString();
  if (typeof now === 'string' && ISO_RE.test(now) && !Number.isNaN(Date.parse(now))) return now;
  throw new TypeError(`now must be an ISO-8601 UTC time (YYYY-MM-DDTHH:MM:SS[.mmm]Z), got ${JSON.stringify(now)}`);
}

const timeZone = (directory) => directory.settings?.timezone ?? DEFAULT_TZ;

function parts(now, directory, opts) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: timeZone(directory), ...opts });
  return Object.fromEntries(fmt.formatToParts(new Date(toMs(now))).map((p) => [p.type, p.value]));
}

/** Hour 0-23 in settings.timezone (UTC when there are no settings). */
export const localHour = (now, directory) => Number(parts(now, directory, { hour: 'numeric', hourCycle: 'h23' }).hour) % 24;

/** YYYYMMDD in settings.timezone, for grant ids. */
export function localDate(now, directory) {
  const p = parts(now, directory, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${p.year}${p.month}${p.day}`;
}

/** A chat by _id or by any of its waIds. */
export const lookupChat = (directory, ref) => directory.chat(ref) ?? directory.chatByWaId(ref);

const ALLOWLISTED = new Set(['address-gated', 'pass-all']);

/** The chat's monitoring mode at `now`: address-gated and pass-all hold only while the monitor grant is active, else off. */
export function effectiveMode(chat, directory, now) {
  const { mode, grantId } = chat.monitoring;
  if (!ALLOWLISTED.has(mode)) return mode;
  return isGrantActive(directory.grant(grantId), now) ? mode : 'off';
}

/** target.chat at `now`. An unknown chat is {known: false, mode: 'off'}. */
export function chatFacts(chat, directory, now) {
  if (!chat) return { known: false, mode: 'off' };
  const m = chat.monitoring;
  return {
    known: true,
    type: chat.type,
    mode: effectiveMode(chat, directory, now),
    watchOnly: m.watchOnly,
    triage: m.triage,
    replyPolicy: chat.replyPolicy,
    noLeak: chat.noLeak === true,
  };
}

/** target.person for a chat: flags merged across the persons on it, so any excluded or do-not-contact one wins. */
export function targetPerson(directory, chat, ref) {
  const found = chat ? [directory.person(chat.personId), ...chat.waIds.map((w) => directory.personByWaId(w))] : [directory.personByWaId(ref)];
  const persons = [...new Set(found.filter(Boolean))];
  if (!persons.length) return null;
  return {
    id: persons[0]._id,
    excluded: persons.some((p) => p.excluded === true),
    doNotContact: persons.some((p) => p.doNotContact === true),
  };
}

/** target {kind: 'chat'} at `now`, for a chat doc or an unknown reference (kept as the id when usable). */
export function chatTarget(chat, ref, directory, now) {
  const id = chat ? chat._id : typeof ref === 'string' && ref.length >= 1 && ref.length <= 200 ? ref : null;
  return { kind: 'chat', ...(id ? { id } : {}), chat: chatFacts(chat, directory, now) };
}

/** context.route for an active route, or nothing. */
export const routeFacts = (route) =>
  route ? { route: { id: route._id, in: route.direction === 'in' || route.direction === 'both', out: route.direction === 'out' || route.direction === 'both' } } : {};

/** Kinds of the grants active now for these ids, sorted and unique. */
export function grantKinds(directory, now, refs) {
  const clean = Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, v.filter((x) => typeof x === 'string')]));
  return [...new Set(directory.activeGrants(now, clean).map((g) => g.kind))].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/** The person id of an actor, if it is a known person. */
export const actorPersonId = (actor) => (actor.kind === 'person' && actor.id ? actor.id : null);

export function requireBoolean(value, name, fn) {
  if (typeof value !== 'boolean') throw new TypeError(`${fn}: ${name} must be a boolean (a safety fact is never guessed)`);
  return value;
}

/** An optional boolean input: absent is `fallback`; anything but a boolean ("true", 1) throws. */
export function optionalBoolean(value, name, fn, fallback = false) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new TypeError(`${fn}: ${name} must be a boolean`);
  return value;
}
