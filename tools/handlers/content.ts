// Content checks for sends and relays (docs/phase-2b.md §4.3, §5.5, §5.6): pure functions, no I/O.
// Secrets (content.hasSecrets), no-leak (chat.noLeak) and the English check (the `english` obligation) are
// heuristics that err on the side of refusing.
import { createHash } from 'node:crypto';

// --- Names, as the owner writes them ---------------------------------------------------------------

/** Lower case, accents dropped, anything but letters and digits as one space: "José-Luis" -> "jose luis". */
export function foldName(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** True when `name` appears in `text` as whole words (accents and case ignored). An empty name never does. */
export function namesIn(text: string, name: string): boolean {
  const n = foldName(name);
  return n.length > 0 && ` ${foldName(text)} `.includes(` ${n} `);
}

// --- Hashes ----------------------------------------------------------------------------------------

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** The duplicate key of a text send: its text, NFC and trimmed. */
export const textHash = (text: string): string => sha256(text.normalize('NFC').trim());

/** The duplicate key of a relay: the same stored message (chat and key), whatever its text. */
export const relayHash = (fromChatId: string, key: string): string => sha256(`relay\n${fromChatId}\n${key}`);

/** What the unknown-outcome check matches a sent message by: its exact body. */
export const bodyHash = (body: string): string => sha256(body);

// --- Digits, in any script --------------------------------------------------------------------

/** NFKC, then every other decimal digit in any script as its ASCII digit. */
export function asciiDigits(text: string): string {
  return text.normalize('NFKC').replace(/\p{Nd}/gu, (c) => {
    const cp = c.codePointAt(0) as number;
    if (cp < 0x80) return c;
    let start = cp;
    while (cp - start < 60 && /\p{Nd}/u.test(String.fromCodePoint(start - 1))) start -= 1;
    return String((cp - start) % 10);
  });
}

/** Lower case, accents dropped, digits in ASCII: what the secrets and no-leak checks read. */
const foldText = (text: string): string => asciiDigits(text).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

// --- Secrets (§4.3) --------------------------------------------------------------------------------

// Words that make a nearby code a secret (English and Spanish, folded).
const CODE_WORDS = /\b(otp|codigo|codigos|code|codes|clave|claves|password|passwords|passcode|contrasena|pin|token|verification|verificacion|2fa|cvv|cvc|cvv2|secret|secreto)\b/g;
const ACCOUNT_WORDS = /\b(cuenta|account|cci|iban|swift|bic|routing|interbancari[oa])\b/g;
/** How far from such a word (in characters) a code counts as near it. */
const NEAR = 80;
const MIXED_CODE = /(?<![\p{L}\p{N}])(?=[a-z0-9]*[0-9])(?=[a-z0-9]*[a-z])[a-z0-9]{6,12}(?![\p{L}\p{N}])/u;
// Digit groups split by spaces, dots, colons, slashes, underscores or dashes: read as one run.
const DIGIT_GROUPS = /[0-9]+(?:[\s.,:/_\u2013\u2014-]{1,4}[0-9]+)*/g;
const IBAN = /\b[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]){10,30}\b/;
// Key and token shapes: provider prefixes, JWTs, PEM blocks, Ottis's own tokens, long random runs.
const KEY_SHAPES = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/,
  /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abprs]|hf|npm)_[A-Za-z0-9_-]{16,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /\bottis_[A-Za-z]{32,}/,
];
// A long random run: mixed-case key alphabet, or hex with letters and digits.
const KEY_RUN = /(?<![A-Za-z0-9_+/=-])[A-Za-z0-9_+/=-]{24,}(?![A-Za-z0-9_+/=-])/g;
const HEX_RUN = /(?<![A-Za-z0-9])(?=[0-9a-f]*[0-9])(?=[0-9a-f]*[a-f])[0-9a-f]{32,}(?![A-Za-z0-9])/i;
const randomRun = (text: string): boolean => HEX_RUN.test(text) || [...text.matchAll(KEY_RUN)].some(([r]) => /[A-Z]/.test(r) && /[a-z]/.test(r) && /[0-9]/.test(r));

/** Luhn's check, on digits only. */
export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return digits.length > 0 && sum % 10 === 0;
}

type Span = [start: number, end: number];
const spansOf = (folded: string, words: RegExp): Span[] => [...folded.matchAll(words)].map((m) => [m.index, m.index + m[0].length]);
const isNear = (at: Span, spans: readonly Span[]): boolean => spans.some(([s, e]) => at[0] <= e + NEAR && at[1] >= s - NEAR);
/** The stretches of `folded` within NEAR characters of a word. */
const stretches = (folded: string, spans: readonly Span[]): string[] => spans.map(([s, e]) => folded.slice(Math.max(0, s - NEAR), e + NEAR));

/** content.hasSecrets: true in doubt (OTP or password word near a code, Luhn card, bank account, key or token shape). */
export function hasSecrets(text: string): boolean {
  const plain = asciiDigits(text);
  if (KEY_SHAPES.some((re) => re.test(plain)) || randomRun(plain) || IBAN.test(plain)) return true;
  const folded = foldText(text);
  const codeWords = spansOf(folded, CODE_WORDS);
  const accountWords = spansOf(folded, ACCOUNT_WORDS);
  if (stretches(folded, codeWords).some((s) => MIXED_CODE.test(s))) return true;
  for (const m of folded.matchAll(DIGIT_GROUPS)) {
    const digits = m[0].replace(/[^0-9]/g, '');
    const at: Span = [m.index, m.index + m[0].length];
    if (digits.length >= 4 && digits.length <= 12 && isNear(at, codeWords)) return true; // a code
    if (digits.length >= 13 && digits.length <= 19 && luhn(digits)) return true; // a card
    if (digits.length >= 14) return true; // an account, or a card that fails Luhn: in doubt
    if (digits.length >= 8 && isNear(at, accountWords)) return true; // an account number named as one
  }
  return false;
}

// --- No-leak (§5.6) --------------------------------------------------------------------------------

/** holdsPhone's rule (tools/names.ts): seven numeric characters anywhere. */
const PHONE_DIGITS = 7;
/** Used with test() only: one allowed character before the @ is enough, so the search starts at each @. */
const EMAIL = /(?<=[^\s@<>()])@[^\s@<>()]+\.[^\s@<>()]{2,}/;
/** A name's word counts on its own from this many letters, unless it is a stopword. */
const NAME_TOKEN_LETTERS = 3;

export interface LeakNames {
  /** Every chat and person name in the directory. */
  all: readonly string[];
    /** The names this chat may get: its own name, its own people, the owner and Ottis. */
  allowed: readonly string[];
}

const tokensOf = (name: string): string[] => foldName(asciiDigits(name)).split(' ').filter(Boolean);

/** The no-leak check for a chat with noLeak: no phone, email or other chat's or person's name. Returns why, or null. */
export function leakOf(text: string, names: LeakNames): 'phone' | 'email' | 'name' | null {
  const plain = asciiDigits(text);
  if ((plain.match(/\p{N}/gu)?.length ?? 0) >= PHONE_DIGITS) return 'phone';
  if (EMAIL.test(plain)) return 'email';
  const allowedNames = new Set(names.allowed.map((n) => foldName(asciiDigits(n))));
  const allowedTokens = new Set(names.allowed.flatMap(tokensOf));
  const words = new Set(tokensOf(plain));
  for (const name of names.all) {
    const n = foldName(asciiDigits(name));
    if (!n || allowedNames.has(n)) continue;
    if (namesIn(plain, name)) return 'name';
    for (const t of tokensOf(name)) {
      if ((t.match(/\p{L}/gu)?.length ?? 0) >= NAME_TOKEN_LETTERS && !EN.has(t) && !ES.has(t) && !allowedTokens.has(t) && words.has(t)) return 'name';
    }
  }
  return null;
}

// --- English (§5.5, the `english` obligation) ------------------------------------------------------

// Common words of each language that the other does not share.
const EN = new Set(
  'the and is are was were be been to of in on at for with from this that these those it its you your we our they their he she his her i my have has had do does did not will would can could should please thanks thank what when where who why how which there here about as an or but if so just all any some'.split(' '),
);
const ES = new Set(
  'el la los las de del que y en un una unos unas es son por para con lo al su sus como pero mas esta este estos estas eso ese hola gracias favor pues tambien muy hay ya donde cuando quien porque mi tu te le les nos ustedes usted ella ellos fue ser estar tengo tiene hacer hoy manana'.split(' '),
);
const SPANISH_MARKS = /[ñ¿¡áéíóú]/i;

/** True when the text reads as English: more English than Spanish stopwords. */
export function isEnglish(text: string): boolean {
  const words = text
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .split(/[^a-z']+/)
    .filter(Boolean);
  let en = 0;
  let es = 0;
  for (const w of words) {
    if (EN.has(w)) en += 1;
    if (ES.has(w)) es += 1;
  }
  if (en === 0 && es === 0) return words.length > 0 && words.length < 6 && !SPANISH_MARKS.test(text);
  return en > es;
}
