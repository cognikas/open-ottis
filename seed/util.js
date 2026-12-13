// Small pure helpers for the seed: slugs, time in a zone, and the owner's words and dates from prose. No I/O, no clock.

/** ASCII slug from a name: accents dropped, lowercase, runs of anything else become "-". May be "". */
export function slugify(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '');
}

/** A name without a trailing "(...)": "Fake Friend (Friend Full Name)" -> "Fake Friend". */
export const baseName = (name) => String(name ?? '').replace(/(?<!\s)\s*\([^()]*\)\s*$/, '').trim() || String(name ?? '').trim();

/** A short, stable hash of a string (FNV-1a, 32 bits, base 36, 6 characters). Not for secrets. */
export function shortHash(text) {
  let h = 0x811c9dc5;
  for (const ch of String(text)) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return h.toString(36).padStart(6, '0').slice(-6);
}

// A run of 7 or more digits in a slug could be a phone number; a leading date (grant ids start with one) does not count.
const DIGIT_RUN = /[0-9]+(?:-[0-9]+)*/g;
const DATE_HEAD = /^20[0-9]{2}(-?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12][0-9]|3[01])(?:-?(?:[01][0-9]|2[0-3])[0-5][0-9])?(?=$|-)/;
const MIN_NUMBER_DIGITS = 7;

/** The part of a digit run after a leading date, or the whole run. */
const afterDate = (run) => run.slice((DATE_HEAD.exec(run)?.[0] ?? '').length);
const isNumberRun = (run) => afterDate(run).replace(/[^0-9]/g, '').length >= MIN_NUMBER_DIGITS;

/** Whether a slug holds a run of 7 or more digits (not counting a leading date). */
export function carriesNumber(slug) {
  return [...String(slug).matchAll(DIGIT_RUN)].some((m) => isNumberRun(m[0]));
}

/** The slug without its number-like runs (a leading date is kept). */
function withoutNumbers(slug) {
  return slug
    .replace(DIGIT_RUN, (run) => (isNumberRun(run) ? run.slice(0, run.length - afterDate(run).length) : run))
    .replace(/-{2,}/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '');
}

/** A 3-character hash for slugs that would have carried a number: lossy on purpose, so it cannot be reversed. */
export const tinyHash = (text) => shortHash(text).slice(-3);

/** Hands out unique slugs; a collision gets a hash suffix of `key`; number-like slugs lose their digits and call `onNumber(slug)`. */
export function slugPool(fallback = 'x', onNumber = () => {}) {
  const used = new Set();
  return (name, key = name) => {
    let base = slugify(name) || fallback;
    const numbered = carriesNumber(base);
    if (numbered) base = withoutNumbers(base) || fallback;
    const hash = numbered ? tinyHash : shortHash;
    const suffixed = (n) => `${base}-${hash(n ? `${key}#${n}` : key)}`;
    let slug = numbered ? suffixed(0) : base;
    for (let n = numbered ? 1 : 0; used.has(slug); n++) slug = suffixed(n);
    used.add(slug);
    if (numbered) onNumber(slug);
    return slug;
  };
}

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const byId = (a, b) => cmp(a._id, b._id);

// ---- time ------------------------------------------------------------------------------------

function zoneParts(ms, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, s: +p.second };
}

const offsetMs = (ms, timeZone) => {
  const p = zoneParts(ms, timeZone);
  return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) - ms;
};

/** A wall-clock time in `timeZone` -> ISO UTC string. */
export function zonedToIso({ y, mo, d, h = 0, mi = 0 }, timeZone) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  let ms = guess - offsetMs(guess, timeZone);
  const second = guess - offsetMs(ms, timeZone);
  if (second !== ms) ms = second;
  return new Date(ms).toISOString();
}

/** {y, mo, d} of an ISO time in `timeZone`. */
export function localDay(iso, timeZone) {
  const p = zoneParts(Date.parse(iso), timeZone);
  return { y: p.y, mo: p.mo, d: p.d };
}

/** YYYYMMDD of an ISO time in `timeZone`, for grant and relay ids. */
export function localYmd(iso, timeZone) {
  const { y, mo, d } = localDay(iso, timeZone);
  return `${y}${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}`;
}

const ISO_Z = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/;

/** A time written in the manual file: ISO UTC, or local "YYYY-MM-DD[ HH:MM]" in `timeZone`; null otherwise. */
export function parseManualTime(value, timeZone) {
  if (typeof value !== 'string') return null;
  if (ISO_Z.test(value) && !Number.isNaN(Date.parse(value))) return new Date(Date.parse(value)).toISOString();
  const m = LOCAL.exec(value.trim());
  if (!m) return null;
  const [, y, mo, d, h = '0', mi = '0'] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31 || +h > 23 || +mi > 59) return null;
  return zonedToIso({ y: +y, mo: +mo, d: +d, h: +h, mi: +mi }, timeZone);
}

// ---- prose: dates, words, channel --------------------------------------------------------------

const DATE = String.raw`(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?(?:\s+~?(\d{1,2}):(\d{2}))?`;
const KEYED_DATE = new RegExp(String.raw`(?:whitelisted on ottis|monitored since|pass-all since)\s+${DATE}`, 'i');
const ANY_DATE = new RegExp(String.raw`(?<![\d/])${DATE}(?![\d/])`);

/** A DATE match -> ISO, or null when it is not a real day/time. A date with no year takes `year`. */
function dateOf(m, year, timeZone) {
  const [, d, mo, y, h, mi] = m;
  if (+mo < 1 || +mo > 12 || +d < 1 || +d > 31) return null;
  if (h !== undefined && (+h > 23 || +mi > 59)) return null;
  const at = zonedToIso({ y: y ? +y : year, mo: +mo, d: +d, h: h === undefined ? 0 : +h, mi: mi === undefined ? 0 : +mi }, timeZone);
  return { at, hasTime: h !== undefined };
}

/**
 * The date (and time) a grant was given, from prose such as "Whitelisted on Ottis 4/11 ~11:40 by the owner".
 * Day/month order; a missing year takes `year`; a date with no time is 00:00 local; an "until" clause is not the grant date.
 * @returns {{at: string, hasTime: boolean} | null}
 */
export function parseProseDate(text, year, timeZone) {
  const s = String(text ?? '').replace(UNTIL_DATE_G, ' ');
  const m = KEYED_DATE.exec(s) ?? ANY_DATE.exec(s);
  return m ? dateOf(m, year, timeZone) : null;
}

const UNTIL_WORD = /\b(?:until|till|hasta)\b/i;
const UNTIL_DATE = new RegExp(String.raw`\b(?:until|till|hasta)\s+(?:el\s+)?${DATE}`, 'i');
const UNTIL_DATE_G = new RegExp(UNTIL_DATE.source, 'gi');
const TIME_LIMITED = /\b(?:temporar(?:y|ily)|temporal|for now|por ahora|for today|only today|solo hoy|this time only)\b/i;
const PERMANENT = /\b(?:permanent(?:e|ly)?|para siempre)\b/i;

/**
 * How long a grant lasts, from prose: "until <date>" gives an end; an unreadable "until" or words like
 * "temporary" make it unreadable; "permanent" says so.
 * @returns {{until: string|null, unreadable: boolean, permanent: boolean}}
 */
export function validityFromProse(text, year, timeZone) {
  const s = String(text ?? '');
  const m = UNTIL_DATE.exec(s);
  const until = m ? dateOf(m, year, timeZone)?.at ?? null : null;
  const unreadable = (UNTIL_WORD.test(s) && !until) || (!until && TIME_LIMITED.test(s));
  return { until, unreadable, permanent: !until && !unreadable && PERMANENT.test(s) };
}

const OPENERS = new Set(['"', '“']);
const CLOSERS = new Set(['"', '”']);

/** Quoted words in prose, outermost quotes only, in order; a quote that could open nests inside one. */
export function quotedWords(text) {
  const s = String(text ?? '');
  const out = [];
  let depth = 0;
  let start = -1;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!OPENERS.has(c) && !CLOSERS.has(c)) continue;
    const prev = i > 0 ? s[i - 1] : '';
    const next = i + 1 < s.length ? s[i + 1] : '';
    const canOpen = OPENERS.has(c) && (prev === '' || /[\s(:[]/.test(prev)) && next !== '' && !/\s/.test(next);
    const canClose = CLOSERS.has(c) && prev !== '' && !/\s/.test(prev);
    if (depth === 0) {
      if (canOpen) {
        depth = 1;
        start = i + 1;
      }
    } else if (canOpen && !(canClose && /[).,;:!?]/.test(next))) {
      depth += 1;
    } else if (canClose) {
      depth -= 1;
      if (depth === 0) {
        const words = s.slice(start, i).trim();
        if (words) out.push(words);
      }
    }
  }
  return out;
}

/** session when the prose says "in session"/"in Claude Code"; whatsapp when it names WhatsApp or the group; else null. */
export function proseChannel(text) {
  const s = String(text ?? '');
  if (/\bin (?:session|claude code)\b/i.test(s)) return 'session';
  if (/whatsapp|\bin (?:the|this) group\b/i.test(s)) return 'whatsapp';
  return null;
}

/**
 * A grant read from prose: date, the owner's quoted words, channel and validity. With a
 * "whitelisted on Ottis <date>" / "monitored since <date>" marker only the quotes after it count.
 * @returns {{at: string|null, hasTime: boolean, words: string[], channel: 'session'|'whatsapp'|null,
 *   until: string|null, unreadable: boolean, permanent: boolean}}
 */
export function grantFromProse(text, year, timeZone) {
  const s = String(text ?? '');
  const keyed = KEYED_DATE.exec(s);
  const date = parseProseDate(s, year, timeZone);
  return {
    at: date?.at ?? null,
    hasTime: date?.hasTime ?? false,
    words: quotedWords(keyed ? s.slice(keyed.index) : s),
    channel: proseChannel(s),
    ...validityFromProse(s, year, timeZone),
  };
}

// ---- WhatsApp ids and numbers ------------------------------------------------------------------

/** "+00 000 000 0001 (main)" -> {phone: "+00 000 000 0001", label: "main"}. */
export function parseNumber(text) {
  const s = String(text ?? '').trim();
  const m = /^(\+[0-9][0-9 ]*[0-9])\s*(?:\((.*)\)\s*)?$/.exec(s);
  if (!m) return { phone: null, label: null, raw: s };
  return { phone: m[1].replace(/\s+/g, ' '), label: m[2] ? m[2].trim() : null, raw: s };
}

export const digits = (s) => String(s ?? '').replace(/\D/g, '');

/** The c.us id of a phone number: its digits (country code first). */
export const cusOf = (phone) => `${digits(phone)}@c.us`;

export const isGroupId = (id) => /@g\.us$/.test(id);
