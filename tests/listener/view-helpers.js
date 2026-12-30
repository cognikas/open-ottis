// Shared by the listener tests: migration 0009's views over plain arrays, served as Mongo serves a view (its pipeline, then
// the query). Only the stages the views use: $match, and an inclusion $project. Not a test file. Fake data only.
import migration from '../../db/migrations/0009-read-views.js';
import { matches } from '../tools/send-helpers.js';

const get = (doc, path) => path.split('.').reduce((o, k) => (o !== null && typeof o === 'object' ? o[k] : undefined), doc);

function put(out, path, v) {
  const keys = path.split('.');
  let o = out;
  for (const k of keys.slice(0, -1)) o = o[k] ??= {};
  o[keys.at(-1)] = v;
}

function project(doc, spec) {
  const out = {};
  if (spec._id !== 0 && doc._id !== undefined) out._id = doc._id;
  for (const [path, v] of Object.entries(spec)) {
    if (path === '_id') continue;
    if (v !== 1) throw new Error(`view-helpers: ${path} is not a plain inclusion`);
    const x = get(doc, path);
    if (x !== undefined) put(out, path, x);
  }
  return out;
}

/** A pipeline of $match and inclusion $project stages over `docs`; copies, never the documents themselves. */
export function applyPipeline(pipeline, docs) {
  let rows = docs;
  for (const stage of pipeline) {
    const [[op, spec], ...more] = Object.entries(stage);
    if (more.length) throw new Error('view-helpers: one operator per stage');
    if (op === '$match') rows = rows.filter((d) => matches(d, spec));
    else if (op === '$project') rows = rows.map((d) => project(d, spec));
    else throw new Error(`view-helpers: ${op} is not served here`);
  }
  return rows.map((d) => structuredClone(d));
}

/** The rows of view `name` (migration 0009) over the documents of the collection under it. */
export const viewRows = (name, source) => applyPipeline(migration.views[name].pipeline, source);

export { matches };
