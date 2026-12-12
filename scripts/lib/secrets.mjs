// Secrets in content, for the pre-commit guard (scripts/guard-staged.mjs) and the repo-wide scan in
// tests/privacy.test.js. Findings carry line, kind and length, never the value. Caught: an ottis_
// token, the auth secret's base64 shape, and any random-looking run of 22+ base64/base64url or
// 32+ hex characters, judged against a fixed word model W (below) with a bound of 2^-T (T = 20).
// Let through on purpose: UUIDs, digests named by sha1/256/384/512 at their exact length, GitHub
// Actions commit pins ("uses: owner/repo@<40 hex>"), and an all-hex base64 secret under 32 characters (about 1 in 10^10). The reasoning for
// the bound: docs/phase-1-g.md (A08). The tables of W are fitted by scripts/fit-secret-model.mjs.

/** Bits a random secret must have over the word model to be let through (see above). */
export const T = 20;
const MIN_BASE64 = 22; // 16 bytes
const MIN_HEX = 32; // 16 bytes
const HEX_STRETCH = new RegExp(`[0-9a-f]{${MIN_HEX},}|[0-9A-F]{${MIN_HEX},}`, 'g');

const TOKEN = /ottis_[A-Za-z0-9]{32,}/g;
// The auth secret: 64 random bytes in base64 (86 characters and "=="), flagged whatever they look like.
const AUTH_SECRET_SHAPE = /(?<![0-9A-Za-z_+/-])[A-Za-z0-9+/]{86}==(?![0-9A-Za-z_+/=-])/g;
const RUN = /(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{22,}(?![A-Za-z0-9+/_-])/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// A digest named by its prefix ("sha256:", "+sha512.", "sha512-"), let through at its exact length.
const DIGEST_LENGTHS = { sha1: [40, 27], sha256: [64, 43], sha384: [96, 64], sha512: [128, 86] };
const DIGEST_BEFORE = /(sha1|sha256|sha384|sha512)[:.]$/i;
const DIGEST_HEAD = /^(sha1|sha256|sha384|sha512)-(.*)$/i;
// A GitHub Actions pin: a line "uses: owner/repo[/path]@" then a 40-character lowercase hex SHA.
const ACTION_PIN_LINE = /^[ \t]*(?:-[ \t]+)?uses:[ \t]*['"]?[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

// ---- the word model W ------------------------------------------------------------------------
// A mixture of four Markov chains over the 66 characters of the runs: names (fitted), Train-Case
// words, lowercase names and paths, and repeats and sequences; moves between them cost SWITCH.
// Levels d are probabilities of about 2^(d - 10), normalized per row with a uniform floor.
const CLASS_LEVELS = {
  '^^': '9,7,6,6',
  '^L': '9,0,0,1',
  '^U': '9,9,0,3',
  '^D': '1,1,9,2',
  '^S': '9,3,3,7',
  LL: '9,6,0,6',
  LU: '9,3,0,0',
  LD: '6,3,8,9',
  LS: '9,4,6,3',
  UL: '9,6,0,2',
  UU: '2,9,0,7',
  UD: '1,3,9,1',
  US: '2,9,0,0',
  DL: '9,8,8,7',
  DU: '5,4,9,1',
  DD: '0,7,9,8',
  DS: '8,1,9,0',
  SL: '9,0,4,2',
  SU: '6,9,1,2',
  SD: '1,0,9,5',
  SS: '6,1,0,9',
};
const PAIR_LEVELS = [
  '0,4,5,6,0,3,5,0,5,0,5,7,5,7,0,6,0,6,7,7,5,2,5,2,4,0',
  '7,0,2,0,8,1,4,0,5,6,0,7,2,0,7,0,0,4,4,0,7,0,0,0,7,0',
  '6,0,2,0,6,0,0,7,4,0,6,6,0,0,8,1,0,6,4,7,4,0,0,0,5,0',
  '7,6,0,5,9,0,3,0,7,0,0,2,5,1,7,0,0,5,6,1,3,0,0,0,4,0',
  '6,1,6,7,4,5,1,0,1,1,0,5,4,7,3,4,5,8,7,6,0,4,4,6,4,0',
  '8,0,0,0,5,6,2,0,8,0,0,5,2,2,7,0,0,7,4,4,6,0,0,1,4,0',
  '6,0,0,0,9,0,2,4,7,0,0,4,2,5,6,0,0,7,6,6,5,0,0,0,0,0',
  '8,0,0,2,9,0,0,0,6,0,0,0,1,0,7,0,0,5,3,4,2,0,0,0,3,0',
  '4,3,5,7,6,5,5,0,0,0,1,6,5,8,7,3,1,5,7,7,0,4,0,2,0,2',
  '5,0,0,0,9,0,0,0,3,0,1,0,0,0,6,0,0,0,9,0,4,5,0,0,0,0',
  '3,0,0,1,9,1,1,0,7,0,0,0,0,6,1,0,0,0,6,0,3,0,0,0,3,0',
  '7,0,0,5,8,2,1,1,7,0,0,7,1,0,7,0,0,1,6,5,6,2,1,0,6,0',
  '8,6,2,4,8,0,0,0,7,2,0,2,4,0,7,7,0,0,5,3,4,0,0,0,0,0',
  '6,0,6,7,7,4,7,0,5,0,4,4,0,4,7,4,0,2,7,7,6,4,1,0,4,0',
  '2,4,5,5,1,5,2,0,2,0,5,6,5,8,4,6,0,7,6,6,6,3,6,0,0,0',
  '7,0,0,5,8,0,0,4,5,0,0,6,2,2,8,6,0,7,4,6,5,0,1,0,2,0',
  '0,0,0,0,0,0,0,0,0,0,0,1,0,0,0,0,0,3,0,0,9,0,0,0,0,0',
  '6,1,4,5,8,1,3,0,7,0,3,4,3,5,7,2,0,4,6,7,6,3,1,0,5,0',
  '6,0,5,0,8,0,1,5,6,0,4,4,3,2,6,3,0,1,7,8,4,0,4,0,4,0',
  '6,0,4,2,8,0,0,7,7,0,0,2,0,1,6,3,0,6,6,6,5,0,2,1,5,0',
  '6,3,3,5,7,2,3,0,5,0,0,7,6,7,2,6,0,7,7,7,0,0,0,0,0,0',
  '8,0,0,0,9,0,0,0,7,0,0,0,0,0,6,0,0,0,1,0,0,0,0,0,0,0',
  '8,0,0,2,6,0,0,7,7,0,0,4,0,7,7,0,0,6,5,0,0,0,0,0,0,0',
  '5,0,7,0,6,2,0,0,6,0,0,3,0,0,0,8,0,0,5,9,0,0,0,0,3,0',
  '3,2,1,0,6,3,0,0,2,0,0,3,4,7,4,9,0,0,8,6,0,0,5,0,3,0',
  '7,1,1,1,9,1,1,1,1,1,1,1,1,1,8,1,1,1,1,1,1,1,1,1,3,2',
];
const FIRST_LEVELS = '7,5,7,6,5,6,4,4,6,3,4,5,5,6,6,6,1,6,6,6,5,4,5,2,1,2';
const SEPARATOR_LEVELS = '9,7,8,0';

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const CLASSES = ['L', 'U', 'D', 'S'];
const SEPARATORS = ['-', '_', '/', '+'];
/** The contexts of the class transitions: the classes of the two characters before ("^" = none). */
export const CLASS_CONTEXTS = Object.keys(CLASS_LEVELS);

/** L(ower), U(pper), D(igit) or S(eparator). */
export const classOf = (ch) => (ch >= 'a' && ch <= 'z' ? 'L' : ch >= 'A' && ch <= 'Z' ? 'U' : ch >= '0' && ch <= '9' ? 'D' : 'S');

/** Probabilities from levels, mixed with a uniform floor (each row sums to 1). */
function probabilities(levels, floor) {
  const w = levels.split(',').map((d) => 2 ** Number(d));
  const sum = w.reduce((a, b) => a + b, 0);
  return w.map((x) => (1 - floor) * (x / sum) + floor / w.length);
}
const NEXT_CLASS = Object.fromEntries(Object.entries(CLASS_LEVELS).map(([k, v]) => [k, probabilities(v, 0.02)]));
const PAIR = PAIR_LEVELS.map((r) => probabilities(r, 0.1));
const FIRST = probabilities(FIRST_LEVELS, 0.1);
const SEPARATOR = probabilities(SEPARATOR_LEVELS, 0.02);

/** Names, fitted: the probability of each character given the ones before. */
function namesStep(state, ch) {
  const k = classOf(ch);
  let p = NEXT_CLASS[state.before][CLASSES.indexOf(k)];
  if (k === 'L' || k === 'U') {
    const i = LETTERS.indexOf(ch.toLowerCase());
    const prev = state.before[1];
    const j = LETTERS.indexOf(state.last.toLowerCase());
    if (k === 'L' && (prev === 'L' || prev === 'U')) p *= PAIR[j][i]; // inside a word
    else if (k === 'U' && prev === 'U') p *= 0.5 * PAIR[j][i] + 0.5 * FIRST[i]; // an acronym or SCREAMING_CASE
    else p *= FIRST[i]; // a word starts
  } else if (k === 'D') p *= digitAfter(state.before[1], state.last, ch);
  else p *= SEPARATOR[SEPARATORS.indexOf(ch)];
  state.before = state.before[1] + k;
  state.last = ch;
  return p;
}

/** A digit: often the one before again (zero-padded ids: 000000000001), else any. */
const digitAfter = (prevClass, last, ch) => (prevClass === 'D' ? (ch === last ? 0.5 : 0.5 / 9) : 0.1);

// Train-Case: capitalized words joined by separators ("Cross-Origin-Resource-Policy").
const TRAIN_NEXT = {
  '^': { L: 0.1, U: 0.8, D: 0.05, S: 0.05 },
  L: { L: 0.85, U: 0.02, D: 0.01, S: 0.12 },
  U: { L: 0.85, U: 0.1, D: 0.01, S: 0.04 },
  D: { L: 0.05, U: 0.1, D: 0.6, S: 0.25 },
  S: { L: 0.1, U: 0.85, D: 0.04, S: 0.01 },
};
const TRAIN_SEPARATOR = { '-': 0.8, _: 0.1, '/': 0.08, '+': 0.02 };
function trainStep(state, ch) {
  const k = classOf(ch);
  let p = TRAIN_NEXT[state.prev][k];
  if (k === 'L' || k === 'U') {
    const i = LETTERS.indexOf(ch.toLowerCase());
    const j = LETTERS.indexOf(state.last.toLowerCase());
    if (k === 'L' && (state.prev === 'L' || state.prev === 'U')) p *= PAIR[j][i];
    else if (k === 'U' && state.prev === 'U') p *= 0.5 * PAIR[j][i] + 0.5 * FIRST[i];
    else p *= FIRST[i];
  } else if (k === 'D') p *= digitAfter(state.prev, state.last, ch);
  else p *= TRAIN_SEPARATOR[ch];
  state.prev = k;
  state.last = ch;
  return p;
}

// Lowercase names and paths, whatever their letters ("/usr/local/bin/yarnpkg"): a-z uniform.
const LOWER_NEXT = {
  '^': { L: 0.6, U: 0.0001, D: 0.05, S: 0.3499 },
  L: { L: 0.84, U: 0.0001, D: 0.02, S: 0.1399 },
  U: { L: 0.5, U: 0.0001, D: 0.2, S: 0.2999 },
  D: { L: 0.2, U: 0.0001, D: 0.6, S: 0.1999 },
  S: { L: 0.9, U: 0.0001, D: 0.08, S: 0.0199 },
};
const LOWER_SEPARATOR = { '-': 0.35, _: 0.13, '/': 0.5, '+': 0.02 };
function lowerStep(state, ch) {
  const k = classOf(ch);
  const p = LOWER_NEXT[state.prev][k] * (k === 'L' || k === 'U' ? 1 / 26 : k === 'D' ? 0.1 : LOWER_SEPARATOR[ch]);
  state.prev = k;
  return p;
}

// Repeats and sequences: the same character again, or the next one in code order; else any of 66.
function stepsStep(state, ch) {
  const code = ch.charCodeAt(0);
  const d = state.code === null ? null : code - state.code;
  state.code = code;
  if (d === null) return 1 / 66;
  return (d === 0 ? 0.45 : 0) + (d === 1 ? 0.45 : 0) + 0.1 / 66;
}

const COMPONENTS = [
  { weight: 0.6, start: () => ({ before: '^^', last: '' }), step: namesStep },
  { weight: 0.1, start: () => ({ prev: '^', last: '' }), step: trainStep },
  { weight: 0.15, start: () => ({ prev: '^' }), step: lowerStep },
  { weight: 0.15, start: () => ({ code: null }), step: stepsStep },
];

// The text may move from one chain to another between characters, with probability SWITCH.
const SWITCH = 0.01;

/** log2 W(run[0..i)) for every i: the model's probability of each prefix of the run. */
export function prefixLog2(run) {
  const K = COMPONENTS.length;
  const states = COMPONENTS.map((c) => c.start());
  const p = COMPONENTS.map((c) => c.weight); // P(in chain k | prefix), summing to 1
  const out = [0];
  let log = 0;
  for (const ch of run) {
    let sum = 0;
    for (let k = 0; k < K; k += 1) {
      const arrive = (1 - SWITCH) * p[k] + (SWITCH / (K - 1)) * (1 - p[k]);
      p[k] = arrive * COMPONENTS[k].step(states[k], ch);
      sum += p[k];
    }
    for (let k = 0; k < K; k += 1) p[k] /= sum;
    log += Math.log2(sum);
    out.push(log);
  }
  return out;
}

/**
 * Whether some stretch [a, b) of the run, at least `min` long, has less than T bits over the word
 * model: bits(b - a) + log2 W(stretch | the run before it) < T, where bits(m) is what a random
 * secret of m characters carries (perChar*m less penalty(m mod 4)). A stretch starts anywhere and
 * ends at the run's end or before a separator ("-", "_", "/", "+"): a stretch cut off inside a word
 * would only lose that word's letters. One pass: the best start for each end, per length class.
 */
function randomStretch(run, L, min, perChar, penalty) {
  const G = (i) => perChar * i + L[i];
  const isSep = (i) => classOf(run[i]) === 'S';
  const best = [-Infinity, -Infinity, -Infinity, -Infinity];
  for (let b = min; b <= run.length; b += 1) {
    const a = b - min;
    if (G(a) > best[a % 4]) best[a % 4] = G(a);
    if (b < run.length && !isSep(b)) continue;
    for (let r = 0; r < 4; r += 1) {
      if (best[r] !== -Infinity && G(b) - best[r] - penalty((((b - r) % 4) + 4) % 4) < T) return true;
    }
  }
  return false;
}
// base64: m characters of a random secret carry 8*floor(3m/4) bits, 6m less 0, 6, 4 or 2.
const BASE64_PENALTY = [0, 6, 4, 2];
const base64Penalty = (m4) => BASE64_PENALTY[m4];

/** Why a run is let through on purpose (a digest with its exact length, a UUID, an action pin), or null. */
function knownShape(text, index, run) {
  if (UUID.test(run)) return 'uuid';
  if (COMMIT_SHA.test(run) && ACTION_PIN_LINE.test(text.slice(text.lastIndexOf('\n', index - 1) + 1, index))) return 'action-pin';
  const exact = (alg, value) => DIGEST_LENGTHS[alg.toLowerCase()].includes(value.length);
  const before = DIGEST_BEFORE.exec(text.slice(Math.max(0, index - 8), index));
  if (before && exact(before[1], run)) return 'digest';
  const head = DIGEST_HEAD.exec(run);
  if (head && exact(head[1], head[2])) return 'digest';
  return null;
}

/** The kind of secret a run holds ("base64 secret", "hex secret"), or null. */
export function runSecret(text, index, run) {
  if (knownShape(text, index, run)) return null;
  const L = prefixLog2(run);
  const pureHex = /^[0-9a-f]+$/i.test(run);
  // base64 stretches (a pure-hex run is not one)
  if (!pureHex && randomStretch(run, L, MIN_BASE64, 6, base64Penalty)) return 'base64 secret';
  // hex: each stretch of hex characters (one case) of 32 or more, given the run before it
  for (const m of run.matchAll(HEX_STRETCH)) {
    const end = m.index + m[0].length;
    if (4 * m[0].length + L[end] - L[m.index] < T) return 'hex secret';
  }
  return null;
}

/** Secret-looking strings in a text, as {kind, line, length} (never the value). */
export function secretData(text) {
  const found = [];
  const lineOf = (index) => text.slice(0, index).split('\n').length;
  const digestBefore = (index) => DIGEST_BEFORE.test(text.slice(Math.max(0, index - 8), index));
  const tokens = new Set();
  for (const m of text.matchAll(TOKEN)) {
    tokens.add(m.index);
    found.push({ kind: 'ottis token', line: lineOf(m.index), length: m[0].length });
  }
  const shaped = new Set();
  for (const m of text.matchAll(AUTH_SECRET_SHAPE)) {
    if (digestBefore(m.index)) continue;
    shaped.add(m.index);
    found.push({ kind: 'auth-secret-shaped base64', line: lineOf(m.index), length: m[0].length });
  }
  for (const m of text.matchAll(RUN)) {
    if (shaped.has(m.index) || (tokens.has(m.index) && /^ottis_[A-Za-z0-9]+$/.test(m[0]))) continue; // reported above
    const kind = runSecret(text, m.index, m[0]);
    if (kind) found.push({ kind, line: lineOf(m.index), length: m[0].length });
  }
  return found;
}
