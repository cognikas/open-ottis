// Local-time helpers of the 2B kit: the zone is the run's settings.timezone (the kit's own in a dry run).
const DAY = 24 * 60 * 60 * 1000;

/** The zone of the kit's fake policy (tests/tools/events-helpers.js holds the same one). */
export const KIT_TZ = 'America/Bogota';

const valid = (tz) => {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The zone of a settings document: its timezone when valid, else UTC. */
export const zoneOfSettings = (doc) => (valid(doc?.timezone) ? doc.timezone : 'UTC');

/** The offset from UTC (ms) of a zone at an instant. */
export function offsetAt(tz, ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );
  return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - Math.floor(ms / 1000) * 1000;
}

/** The local date (YYYY-MM-DD) of a time. */
export const localDate = (ms, tz) => new Date(ms + offsetAt(tz, ms)).toISOString().slice(0, 10);

const wallAt = (ms, hhmm, tz) => {
  const [h, m] = hhmm.split(':').map(Number);
  const d = new Date(ms + offsetAt(tz, ms));
  const guess = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  return guess - offsetAt(tz, guess - offsetAt(tz, guess));
};

/** The most recent HH:MM local time at or before `ms`. */
export function lastLocal(ms, hhmm, tz) {
  let at = wallAt(ms, hhmm, tz);
  if (at > ms) at -= DAY;
  return at;
}

/** The next HH:MM local time after `ms`. */
export function nextLocal(ms, hhmm, tz) {
  let at = wallAt(ms, hhmm, tz);
  if (at <= ms) at += DAY;
  return at;
}

/** The live run's own fence: outside 09:00 to 21:00 local time the tools hold third-party sends. */
export function inQuietHours(ms, tz) {
  const h = Number(new Date(ms + offsetAt(tz, ms)).toISOString().slice(11, 13));
  return h < 9 || h >= 21;
}
