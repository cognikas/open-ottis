// decide(request, ruleset) -> { verdict, ruleId, reason, obligations, trace } (docs/phase-1.md §2, §3).
// Pure: no I/O, no clock (time is request.context.now), no randomness; neither input is mutated.
import { evaluate, getPath, clip, isTextPath } from './condition.js';
import { PATH_RE, validateDoc } from './schemas.js';

const EFFECT_RANK = { deny: 0, ask: 1, allow: 2 };

/** Conflict order: locked rules first, then priority desc, then deny > ask > allow, then _id asc. */
export function compareRules(a, b) {
  return (
    (b.locked === true) - (a.locked === true) ||
    b.priority - a.priority ||
    EFFECT_RANK[a.effect] - EFFECT_RANK[b.effect] ||
    (a._id < b._id ? -1 : a._id > b._id ? 1 : 0)
  );
}

// The capture keeps its spaces; callers trim it.
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/** Paths a reason may never interpolate: message text and anything under content. */
export const isPrivatePath = (path) => isTextPath(path) || path === 'content' || path.startsWith('content.');

/** The {{path}} placeholders of a reason, in order. */
export const placeholdersOf = (reason) => [...String(reason).matchAll(PLACEHOLDER)].map((m) => m[1].trim());

/** Fills {{path}} from the request; message.text and content show as <redacted>, a missing value as "unknown". */
export function interpolate(reason, request) {
  const out = String(reason).replace(PLACEHOLDER, (_, inner) => {
    const path = inner.trim();
    if (!PATH_RE.test(path) || isPrivatePath(path)) return '<redacted>';
    const v = getPath(request, path);
    if (v === undefined) return 'unknown';
    if (Array.isArray(v)) return v.map((x) => (x !== null && typeof x === 'object' ? '{...}' : String(x))).join(',');
    if (v !== null && typeof v === 'object') return '{...}';
    return String(v);
  });
  return clip(out);
}

function checkRule(rule) {
  const ok =
    typeof rule._id === 'string' &&
    Object.hasOwn(EFFECT_RANK, rule.effect) &&
    Number.isInteger(rule.priority) &&
    typeof rule.reason === 'string' &&
    (rule.obligations === undefined || Array.isArray(rule.obligations));
  if (!ok) throw new Error(`decide: rule ${JSON.stringify(rule._id)} is malformed; run validateRuleset`);
}

/**
 * @param {object} request  an engine request (model/request.schema.json), facts already resolved
 * @param {{version?: string, rules: unknown[]}} ruleset  rules that passed validateRuleset (each is checked again)
 * @returns {{verdict: 'allow'|'deny'|'ask', ruleId: string, reason: string, obligations: object[], trace: object[]}}
 *
 * Enabled locked rules are tried first. An invalid request is denied (engine:invalid-request); with no
 * match the answer is deny (engine:no-match), fail closed. A malformed ruleset throws.
 */
export function decide(request, ruleset) {
  if (!ruleset || !Array.isArray(ruleset.rules)) throw new TypeError('decide: ruleset.rules must be an array');
  const invalid = validateDoc('request', request);
  if (invalid.length) {
    return { verdict: 'deny', ruleId: 'engine:invalid-request', reason: clip(`invalid request: ${invalid.join('; ')}`), obligations: [], trace: [] };
  }
  const candidates = ruleset.rules.filter((r) => r !== null && typeof r === 'object' && r.action === request.action && r.enabled === true);
  candidates.forEach(checkRule);
  candidates.sort(compareRules);

  const trace = [];
  for (const rule of candidates) {
    const { ok, why } = evaluate(rule.when, request, rule._id);
    const step = { ruleId: rule._id, priority: rule.priority, effect: rule.effect, matched: ok };
    if (!ok) {
      trace.push({ ...step, why: clip(why) });
      continue;
    }
    trace.push(step);
    return {
      verdict: rule.effect,
      ruleId: rule._id,
      reason: interpolate(rule.reason, request),
      obligations: structuredClone(rule.obligations ?? []),
      trace,
    };
  }
  return { verdict: 'deny', ruleId: 'engine:no-match', reason: 'no rule matched; fail closed', obligations: [], trace };
}
