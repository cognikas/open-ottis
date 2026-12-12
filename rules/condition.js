// The condition language (docs/phase-1.md §2) and the strings the trace shows.
// A condition is {all: [...]}, {any: [...]}, {not: c} or a leaf {path, op, value[, flags]}.
import { PATH_RE } from './schemas.js';

/** What the trace shows instead of message text and of any string over 40 characters. */
export const TEXT = '<text>';
const MAX_SHOWN = 40;
const MAX_WHY = 300;

/** Value at a dot path ("message.trivial"), own properties of plain objects only. */
export function getPath(obj, path) {
  let v = obj;
  for (const key of path.split('.')) {
    if (v === null || typeof v !== 'object' || Array.isArray(v) || !Object.hasOwn(v, key)) return undefined;
    v = v[key];
  }
  return v;
}

/** message.text is message content: never shown in a trace, never interpolated. */
export const isTextPath = (path) => path === 'message.text' || path.startsWith('message.text.');

/** Longest `matches` pattern a ruleset may hold. */
export const MAX_PATTERN = 200;
/** `matches` tests at most this many characters of the value. */
export const MAX_SUBJECT = 4096;

/**
 * Why a `matches` pattern could backtrack without bound, or null when it is safe: too long, or a risky
 * group (one holding a quantifier or an alternation) followed by a quantifier that can repeat.
 * Conservative: (a+)? passes, (a+){2} does not.
 */
export function unsafePattern(pattern) {
  if (typeof pattern !== 'string') return 'not a string';
  if (pattern.length > MAX_PATTERN) return `longer than ${MAX_PATTERN} characters`;
  // the quantifier at j: its length (a lazy ? included) and whether it can match more than once; null if none
  const quantifierAt = (j) => {
    let len;
    let many;
    if (pattern[j] === '*' || pattern[j] === '+') [len, many] = [1, true];
    else if (pattern[j] === '?') [len, many] = [1, false];
    else if (pattern[j] === '{') {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(pattern.slice(j));
      if (!m) return null; // a literal brace (or a syntax error that RegExp reports)
      const max = m[2] === undefined ? Number(m[1]) : m[3] === '' ? Infinity : Number(m[3]);
      [len, many] = [m[0].length, max > 1];
    } else return null;
    if (pattern[j + len] === '?') len++;
    return { len, many };
  };
  const stack = [{ risky: false }];
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === '\\') {
      i += 2;
    } else if (c === '[') {
      i++;
      if (pattern[i] === '^') i++;
      if (pattern[i] === ']') i++;
      while (i < pattern.length && pattern[i] !== ']') i += pattern[i] === '\\' ? 2 : 1;
      i++;
    } else if (c === '(') {
      stack.push({ risky: false });
      i++;
      // (?: (?= (?! (?<= (?<! (?<name>: this ? opens the group, it is not a quantifier
      if (pattern[i] === '?') {
        i++;
        if (pattern[i] === '<' && pattern[i + 1] !== '=' && pattern[i + 1] !== '!') {
          while (i < pattern.length && pattern[i] !== '>') i++;
          i++;
        } else {
          if (pattern[i] === '<') i++;
          if (pattern[i] === ':' || pattern[i] === '=' || pattern[i] === '!') i++;
        }
      }
    } else if (c === ')') {
      const group = stack.length > 1 ? stack.pop() : { risky: false };
      i++;
      const q = quantifierAt(i);
      if (group.risky && q?.many) return 'nested quantifier';
      if (group.risky || q) stack.at(-1).risky = true;
      if (q) i += q.len;
    } else if (c === '|') {
      stack.at(-1).risky = true;
      i++;
    } else {
      const q = quantifierAt(i);
      if (q) stack.at(-1).risky = true;
      i += q ? q.len : 1;
    }
  }
  return null;
}

// Compiled `matches` regexes by (flags, pattern); memoization only
const COMPILED = new Map();
const MAX_COMPILED = 1000;

function compile(pattern, flags) {
  const key = `${flags}/${pattern}`;
  let re = COMPILED.get(key);
  if (!re) {
    const problem = unsafePattern(pattern) ?? (/^[imsu]*$/.test(flags) ? null : `flags ${JSON.stringify(flags)}`);
    if (problem) throw new Error(`unsafe regex (${problem})`);
    re = new RegExp(pattern, flags);
    if (COMPILED.size >= MAX_COMPILED) COMPILED.clear();
    COMPILED.set(key, re);
  }
  return re;
}

// missing values (undefined) follow the table in docs/phase-1.md §2 through plain JS semantics
const OPS = {
  eq: (v, x) => v === x,
  ne: (v, x) => v !== x,
  in: (v, x) => Array.isArray(x) && x.includes(v),
  nin: (v, x) => !(Array.isArray(x) && x.includes(v)),
  gt: (v, x) => typeof v === 'number' && v > x,
  gte: (v, x) => typeof v === 'number' && v >= x,
  lt: (v, x) => typeof v === 'number' && v < x,
  lte: (v, x) => typeof v === 'number' && v <= x,
  exists: (v, x) => (v !== undefined) === x,
  contains: (v, x) => Array.isArray(v) && v.includes(x),
  // flags are only [imsu] (no g or y), so a shared regex keeps no state
  matches: (v, x, flags) => typeof v === 'string' && compile(x, flags).test(v.slice(0, MAX_SUBJECT)),
};

function show(v, text) {
  if (v === undefined) return 'missing';
  if (typeof v === 'string') return text || v.length > MAX_SHOWN ? TEXT : JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => show(x, text)).join(',')}]`;
  if (v !== null && typeof v === 'object') return '{...}';
  return String(v);
}

function showValue(leaf) {
  if (leaf.op !== 'matches') return show(leaf.value, false);
  return leaf.value.length > MAX_SHOWN ? TEXT : `/${leaf.value}/${leaf.flags || ''}`;
}

/** "message.trivial eq true: got false". Message text and long strings show as <text>. */
export function describeLeaf(leaf, v) {
  return `${leaf.path} ${leaf.op} ${showValue(leaf)}: got ${show(v, isTextPath(leaf.path))}`;
}

export const clip = (s, max = MAX_WHY) => (s.length > max ? `${s.slice(0, max - 3)}...` : s);

function malformed(ruleId, what) {
  return new Error(`rule ${ruleId}: ${what}; run validateRuleset`);
}

/**
 * Evaluates a condition against a request: {ok, why}; for a miss, why is the first leaf that failed.
 * Throws on a malformed condition (the ruleset should have failed validateRuleset).
 */
export function evaluate(cond, request, ruleId = '?') {
  if (cond === null || typeof cond !== 'object' || Array.isArray(cond)) throw malformed(ruleId, 'condition is not an object');
  if (Object.hasOwn(cond, 'all')) {
    if (!Array.isArray(cond.all)) throw malformed(ruleId, '"all" is not an array');
    let first = null;
    for (const c of cond.all) {
      const r = evaluate(c, request, ruleId);
      if (!r.ok) return r;
      first ??= r;
    }
    return { ok: true, why: first ? first.why : 'all []' };
  }
  if (Object.hasOwn(cond, 'any')) {
    if (!Array.isArray(cond.any)) throw malformed(ruleId, '"any" is not an array');
    let first = null;
    for (const c of cond.any) {
      const r = evaluate(c, request, ruleId);
      if (r.ok) return r;
      first ??= r;
    }
    return { ok: false, why: first ? first.why : 'any []' };
  }
  if (Object.hasOwn(cond, 'not')) {
    const r = evaluate(cond.not, request, ruleId);
    return { ok: !r.ok, why: `not(${r.why})` };
  }
  const { path, op, value, flags } = cond;
  if (typeof path !== 'string' || !PATH_RE.test(path)) throw malformed(ruleId, `bad path ${JSON.stringify(path)}`);
  if (!Object.hasOwn(OPS, op)) throw malformed(ruleId, `unknown op ${JSON.stringify(op)}`);
  const v = getPath(request, path);
  let ok;
  try {
    ok = OPS[op](v, value, flags || '');
  } catch (e) {
    throw malformed(ruleId, `${op} on ${path} failed (${e.message})`);
  }
  return { ok, why: describeLeaf(cond, v) };
}

/** Every leaf of a condition, depth first. Tolerates malformed input (for validation). */
export function leavesOf(cond) {
  if (cond === null || typeof cond !== 'object') return [];
  if (Array.isArray(cond.all)) return cond.all.flatMap(leavesOf);
  if (Array.isArray(cond.any)) return cond.any.flatMap(leavesOf);
  if (Object.hasOwn(cond, 'not')) return leavesOf(cond.not);
  return [cond];
}
