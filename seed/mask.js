// Masks WhatsApp ids, phone numbers and long digit runs down to the last 4 digits.

// Starts only at the first digit of a run of digits and hyphens.
const WA_ID = /[0-9](?<![0-9]-*[0-9])[0-9-]*@(?:c\.us|g\.us|lid|s\.whatsapp\.net)/g;
const PHONE = /(?<![\w)\]])\+[0-9][0-9 ().-]*[0-9]/g;
// Digit groups joined by single spaces, dashes or dots, standing alone (not in a word, hash, date path, masked value or grant/relay id).
const NUMBER = /(?<![\w•+/.-])(?<!(?:grant|relay):)[0-9]+(?:[ .-][0-9]+)*(?![\w•/])/g;
const DATE_START = /^[0-9]{4}-[0-9]{2}-[0-9]{2}/;
const KEEP = 4;
const MIN_DIGITS = 7;

/** Every digit but the last 4 of the match becomes "•" (separators are kept). */
function maskDigits(s) {
  const total = (s.match(/[0-9]/g) ?? []).length;
  let seen = 0;
  return s.replace(/[0-9]/g, (d) => (++seen > total - KEEP ? d : '•'));
}

/** A number written without "+": 7 or more digits with a group of at least 3. A leading ISO date stays. */
function maskNumber(m) {
  if (DATE_START.test(m)) return m.length <= 11 ? m : m.slice(0, 11) + maskNumber(m.slice(11));
  const groups = m.split(/[ .-]/);
  const total = groups.reduce((n, g) => n + g.length, 0);
  if (total < MIN_DIGITS || Math.max(...groups.map((g) => g.length)) < 3) return m;
  return maskDigits(m);
}

/** A string with every WhatsApp id and phone number (7+ digits, with or without "+", grouped or not) masked. */
export function maskText(text) {
  if (typeof text !== 'string') return text;
  return text
    .replace(WA_ID, maskDigits)
    .replace(PHONE, (m) => ((m.match(/[0-9]/g) ?? []).length >= MIN_DIGITS ? maskDigits(m) : m))
    .replace(NUMBER, maskNumber);
}

/** A deep copy with every string masked. */
export function maskDeep(value) {
  if (typeof value === 'string') return maskText(value);
  if (Array.isArray(value)) return value.map(maskDeep);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, maskDeep(v)]));
  return value;
}
