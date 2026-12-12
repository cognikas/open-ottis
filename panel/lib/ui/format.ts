// Client-safe display helpers (no server imports).

// Times use a fixed locale and the settings' time zone (passed in), the same text on server and
// browser. Stored values and /api/v1 stay ISO UTC.
export const FALLBACK_TIME_ZONE = 'UTC';

/** True when Intl accepts the name as an IANA time zone. */
export function isTimeZone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The zone label shown after a time: the city part of the IANA name, or "UTC". */
export function zoneLabel(tz: string): string {
  if (/^(Etc\/)?(UTC|GMT|Zulu|UCT)$/.test(tz)) return 'UTC';
  return (tz.split('/').pop() ?? tz).replaceAll('_', ' ');
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(tz, f);
  }
  return f;
}

type Parts = { year: string; month: string; day: string; hour: string; minute: string; second: string };
function localParts(d: Date, tz: string): Parts {
  const out: Parts = { year: '', month: '', day: '', hour: '', minute: '', second: '' };
  for (const p of formatter(tz).formatToParts(d)) if (p.type in out) out[p.type as keyof Parts] = p.value;
  return out;
}

function toDate(v: string | Date | null | undefined): Date | null {
  if (!v) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** An instant as local date and time with the zone label, or an em dash. */
export function fmtTime(iso: string | Date | null | undefined, tz: string): string {
  const d = toDate(iso);
  if (!d) return '—';
  const p = localParts(d, tz);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${zoneLabel(tz)}`;
}

/** The local day of an instant, "YYYY-MM-DD", or an em dash. */
export function fmtDate(iso: string | Date | null | undefined, tz: string): string {
  const d = toDate(iso);
  return d ? localDay(d, tz) : '—';
}

/** The local day of an instant, "YYYY-MM-DD" (proposal ids and daily caps use it too). */
export function localDay(d: Date, tz: string): string {
  const p = localParts(d, tz);
  return `${p.year}-${p.month}-${p.day}`;
}

/**
 * A local wall-clock time ("2026-12-09T00:49", as a datetime-local input gives it) as the ISO
 * UTC instant; null when it is not one.
 */
export function localInputToIso(local: string, tz: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map((x) => Number(x ?? 0));
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const offset = (ms: number) => {
    const p = localParts(new Date(ms), tz);
    return Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) - ms;
  };
  // The offset at the guess, then at the result (exact for a zone without daylight saving).
  let at = wall - offset(wall);
  at = wall - offset(at);
  const p = localParts(new Date(at), tz);
  const back = `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  return back === `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] ?? '00'}` ? new Date(at).toISOString() : null;
}

/** What an action refusal means, in plain words. */
export function refusalText(error: string): string {
  switch (error) {
    case 'signed-out':
      return 'Your session has ended. Sign in again.';
    case 'denied':
      return 'You are not allowed to do that.';
    case 'step-up':
      return 'This needs a fresh authenticator code.';
    case 'invalid':
      return 'That input was not accepted.';
    case 'conflict':
      return 'That conflicts with the current state.';
    case 'limit':
      return 'Limit reached.';
    default:
      return 'Unavailable right now. Try again later.';
  }
}
