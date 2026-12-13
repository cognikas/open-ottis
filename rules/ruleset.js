// validateRuleset(rules) -> errors[]: the checks a ruleset must pass before decide() sees it.
import { leavesOf, unsafePattern } from './condition.js';
import { isPrivatePath, placeholdersOf } from './engine.js';
import { ACTIONS, PATH_RE, validateDoc } from './schemas.js';

/** A catch-all is an enabled priority-0 rule whose condition is {"all": []}. */
export function isCatchAll(rule) {
  const w = rule?.when;
  return (
    rule?.enabled === true &&
    rule.priority === 0 &&
    w !== null &&
    typeof w === 'object' &&
    Object.keys(w).length === 1 &&
    Array.isArray(w.all) &&
    w.all.length === 0
  );
}

/**
 * Checks each rule against its schema, _id uniqueness and prefix (rule:<action>.<name>), `matches` regex
 * safety, {{path}} placeholders, and a catch-all per action.
 * @param {unknown[]} rules
 * @returns {string[]} errors, empty when the ruleset is usable
 */
export function validateRuleset(rules) {
  if (!Array.isArray(rules)) return ['rules must be an array'];
  const errors = [];
  const seen = new Set();
  rules.forEach((rule, i) => {
    const label = typeof rule?._id === 'string' ? rule._id : `rules[${i}]`;
    for (const e of validateDoc('rule', rule)) errors.push(`${label}: ${e}`);
    if (rule === null || typeof rule !== 'object') return;
    if (typeof rule._id === 'string') {
      if (seen.has(rule._id)) errors.push(`${label}: duplicate _id`);
      seen.add(rule._id);
      if (typeof rule.action === 'string' && !rule._id.startsWith(`rule:${rule.action}.`)) {
        errors.push(`${label}: _id must start with rule:${rule.action}.`);
      }
    }
    for (const leaf of leavesOf(rule.when)) {
      if (leaf.op !== 'matches' || typeof leaf.value !== 'string') continue;
      const unsafe = unsafePattern(leaf.value);
      if (unsafe) {
        errors.push(`${label}: regex on ${leaf.path} is refused (${unsafe})`);
        continue;
      }
      try {
        new RegExp(leaf.value, typeof leaf.flags === 'string' ? leaf.flags : '');
      } catch (e) {
        errors.push(`${label}: regex on ${leaf.path} does not compile (${e.message})`);
      }
    }
    for (const p of placeholdersOf(rule.reason ?? '')) {
      if (!PATH_RE.test(p)) errors.push(`${label}: placeholder {{${p}}} is not a request path`);
      else if (isPrivatePath(p)) errors.push(`${label}: placeholder {{${p}}} may not be interpolated (message.text, content)`);
    }
  });
  for (const action of ACTIONS) {
    if (!rules.some((r) => r?.action === action && isCatchAll(r))) {
      errors.push(`${action}: no catch-all (enabled, priority 0, when {"all": []})`);
    }
  }
  return errors;
}
