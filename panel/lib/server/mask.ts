// Masking of phone numbers and WhatsApp ids, everywhere by default. A number keeps its country code
// and last 3 digits in fixed groups ("+51 ••• ••• 123"); ids that carry a number get a keyed tag
// (maskId). No I/O.
import { createHmac, randomBytes } from 'node:crypto';

export const BULLETS = '•••';

// ITU zones: codes starting with 1 or 7 have one digit; these have two; every other code has three.
const TWO_DIGIT_CODES = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66', '81', '82', '84',
  '86', '90', '91', '92', '93', '94', '95', '98',
]);

function countryCode(digits: string): string {
  if (digits[0] === '1' || digits[0] === '7') return digits.slice(0, 1);
  if (TWO_DIGIT_CODES.has(digits.slice(0, 2))) return digits.slice(0, 2);
  return digits.slice(0, 3);
}

// Already masked values pass through unchanged (masking twice is a no-op).
const MASKED_PHONE = /^(\+[0-9]{1,3} )?••• ••• [0-9]{3}$/;
const MASKED_WA_ID = /^•••[0-9]{0,3}@(c\.us|g\.us|lid|s\.whatsapp\.net)$/;

/** "+00 000 000 123" -> "+00 ••• ••• 123"; without "+": "••• ••• 123"; under 7 digits: "•••". */
export function maskPhone(value: unknown): string {
  if (typeof value !== 'string') return BULLETS;
  if (MASKED_PHONE.test(value) || value === BULLETS) return value;
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return BULLETS;
  const last = digits.slice(-3);
  if (value.trim().startsWith('+')) return `+${countryCode(digits)} ${BULLETS} ${BULLETS} ${last}`;
  return `${BULLETS} ${BULLETS} ${last}`;
}

const WA_ID_RE = /^([0-9][0-9-]*)@(c\.us|g\.us|lid|s\.whatsapp\.net)$/;

/** "<digits>@c.us" -> "•••001@c.us" (also @g.us, @lid, @s.whatsapp.net); anything else: "•••". */
export function maskWaId(value: unknown): string {
  if (typeof value !== 'string') return BULLETS;
  if (MASKED_WA_ID.test(value) || value === BULLETS) return value;
  const m = WA_ID_RE.exec(value.trim());
  if (!m) return BULLETS;
  const digits = (m[1] ?? '').replace(/\D/g, '');
  return `${BULLETS}${digits.slice(-3)}@${m[2]}`;
}

// ---- ids that carry a number ----
// An id whose slug holds 7 or more digits is masked like a phone and gets a keyed tag ("~" + 8 hex)
// so masked ids stay unique and resolveMaskedId can map them back; a leading date (20YYMMDD) is
// kept.

const ID_TOKEN = /\b[a-z][a-z0-9-]*:[A-Za-z0-9][A-Za-z0-9._-]*/g;
const ID_SHAPE = /^([a-z][a-z0-9-]*):([A-Za-z0-9][A-Za-z0-9._-]*)$/;
const DIGIT_RUN = /[0-9]+(?:[-._][0-9]+)*/g;
const DATE_HEAD = /^20[0-9]{2}([-._]?)(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12][0-9]|3[01])(?:[-._T]?(?:[01][0-9]|2[0-3])[0-5][0-9])?(?=$|[-._])/;
const MIN_ID_DIGITS = 7;
const KEY_SLOT = Symbol.for('ottis.panel.idMaskKey');

type KeyHolder = { [KEY_SLOT]?: Buffer };

/** Sets the key of the id tags (db.ts derives it from the auth secret, so tags survive restarts). */
export function setIdMaskKey(key: Uint8Array): void {
  (globalThis as KeyHolder)[KEY_SLOT] = Buffer.from(key);
}

/** The tag key; without one set, a random per-process key (tags then change on restart). */
function idMaskKey(): Buffer {
  const g = globalThis as KeyHolder;
  g[KEY_SLOT] ??= randomBytes(32);
  return g[KEY_SLOT];
}

/** The masked form of one digit run, or null when it is kept (short, or only a date). */
function maskRun(run: string): string | null {
  const head = DATE_HEAD.exec(run)?.[0] ?? '';
  const rest = run.slice(head.length);
  const digits = rest.replace(/\D/g, '');
  if (digits.length < MIN_ID_DIGITS) return null;
  const sep = head && /^[-._]/.test(rest) ? rest.slice(0, 1) : '';
  return `${head}${sep}${BULLETS}${digits.slice(-3)}`;
}

/** "person:00000000001" -> "person:•••001~1a2b3c4d"; an id without such a run is returned as is. */
export function maskId(id: string): string {
  const m = ID_SHAPE.exec(id);
  if (!m) return id;
  let changed = false;
  const slug = (m[2] ?? '').replace(DIGIT_RUN, (run) => {
    const masked = maskRun(run);
    if (masked === null) return run;
    changed = true;
    return masked;
  });
  if (!changed) return id;
  const tag = createHmac('sha256', idMaskKey()).update(id).digest('hex').slice(0, 8);
  return `${m[1]}:${slug}~${tag}`;
}

export const isMaskedId = (id: string): boolean => id.includes(BULLETS);

/** The real id among the candidates whose masked form is the given one; null when none is. */
export function resolveMaskedId(given: string, candidates: Iterable<string>): string | null {
  if (!isMaskedId(given)) return given;
  for (const c of candidates) if (maskId(c) === given) return c;
  return null;
}

// Shapes found inside free text (guidance, notes, trace lines). A WhatsApp id starts only at the first digit of a run.
const TEXT_WA_ID = /[0-9](?<![0-9]-*[0-9])[0-9-]*@(?:c\.us|g\.us|lid|s\.whatsapp\.net)/g;
const TEXT_PHONE = /(?<![\w)\]])\+[0-9][0-9 ().-]*[0-9]/g;
const TEXT_GROUPED = /(?<![\w+/.:-])[0-9]+(?:[ .-][0-9]+)+(?![\w/])/g;
const TEXT_RUN = /(?<![A-Za-z0-9_:+-])[0-9]{9,}(?![A-Za-z0-9_])/g;
const ISO_DATE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}/;

/** Masks every phone number and WhatsApp id inside a free text. */
export function scrubText(text: string): string {
  return text
    .replace(ID_TOKEN, (m) => maskId(m))
    .replace(TEXT_WA_ID, (m) => maskWaId(m))
    .replace(TEXT_PHONE, (m) => (m.replace(/\D/g, '').length >= 7 ? maskPhone(m) : m))
    .replace(TEXT_GROUPED, (m) => {
      if (ISO_DATE.test(m)) return m;
      const groups = m.split(/[ .-]/);
      const digits = groups.join('');
      return digits.length >= 9 && Math.max(...groups.map((g) => g.length)) >= 3 ? maskPhone(m) : m;
    })
    .replace(TEXT_RUN, (m) => maskPhone(m));
}

const PHONE_KEYS = new Set(['phone', 'phones']);
const WA_KEYS = new Set(['waId', 'waIds']);

/**
 * A deep copy with every phone and WhatsApp id masked (fields phone(s), waId(s) by shape; other
 * strings scrubbed).
 */
export function maskDeep<T>(value: T): T {
  return walk(value, null) as T;
}

function walk(value: unknown, key: string | null): unknown {
  if (Array.isArray(value)) return value.map((v) => walk(v, key));
  if (typeof value === 'string') {
    if (key !== null && PHONE_KEYS.has(key)) return maskPhone(value);
    if (key !== null && WA_KEYS.has(key)) return maskWaId(value);
    return scrubText(value);
  }
  if (value instanceof Date) return new Date(value.getTime());
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = walk(v, k);
    return out;
  }
  return value;
}
