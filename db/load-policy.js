// loadPolicy(db): reads, validates and versions the policy and builds the directory. Loads at
// start and on reload().
import { createHash } from 'node:crypto';
import { buildDirectory, defaultRules, validateDoc, validateRuleset } from '../rules/index.js';
import { COLLECTIONS } from './collections.js';

// Key-sorted JSON: the version does not depend on field order.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

// Every locked default must be in the database, enabled and equal to the default; no other rule may be locked.
function assertLockedRules(rules) {
  const strip = ({ createdAt, updatedAt, ...rest }) => canonical(rest);
  const byId = new Map(rules.map((r) => [r._id, r]));
  const locked = defaultRules().filter((r) => r.locked === true);
  for (const def of locked) {
    const row = byId.get(def._id);
    if (!row) throw new Error(`loadPolicy: locked rule ${JSON.stringify(def._id)} is missing`);
    if (row.enabled !== true) throw new Error(`loadPolicy: locked rule ${JSON.stringify(def._id)} is disabled`);
    if (strip(row) !== strip(def)) throw new Error(`loadPolicy: locked rule ${JSON.stringify(def._id)} differs from its default`);
  }
  const known = new Set(locked.map((r) => r._id));
  for (const r of rules) {
    if (r.locked === true && !known.has(r._id)) {
      throw new Error(`loadPolicy: rule ${JSON.stringify(r._id)} is marked locked but is not a locked default`);
    }
  }
}

export const rulesetVersion = (rules) =>
  createHash('sha256')
    .update(canonical(rules.filter((r) => r.enabled === true).sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0))))
    .digest('hex');

/** @returns {Promise<{ ruleset: {version: string, rules: object[]}, directory: object }>} */
export async function loadPolicy(db) {
  const docs = {};
  for (const [coll, entity] of Object.entries(COLLECTIONS)) {
    docs[coll] = await db.collection(coll).find({}).sort({ _id: 1 }).toArray();
    for (const doc of docs[coll]) {
      const errors = validateDoc(entity, doc);
      if (errors.length) throw new Error(`loadPolicy: ${coll} document ${JSON.stringify(doc._id)} is invalid: ${errors.join('; ')}`);
    }
  }
  assertLockedRules(docs.rules);
  const errors = validateRuleset(docs.rules);
  if (errors.length) throw new Error(`loadPolicy: ruleset is not usable: ${errors.join('; ')}`);
  return {
    ruleset: { version: rulesetVersion(docs.rules), rules: docs.rules },
    directory: buildDirectory(docs),
  };
}

/** A loaded policy that reload() refreshes on demand (a failed reload keeps the previous one). */
export async function createPolicy(db) {
  let current = await loadPolicy(db);
  return {
    get: () => current,
    reload: async () => (current = await loadPolicy(db)),
  };
}
