// Shared by tests/seed/*.test.js (not a test file itself): the fake sources and one planned seed.
import { readFileSync } from 'node:fs';
import { defaultRules } from '../../rules/index.js';
import { planSeed } from '../../seed/index.js';

const FIXTURES = new URL('../fixtures/seed/', import.meta.url);
export const readFixture = (name) => JSON.parse(readFileSync(new URL(name, FIXTURES), 'utf8'));

export const NOW = '2026-12-05T15:00:00.000Z';
/** undatedAt in the fake manual file (2026-12-04 00:00 local time): the stamp of documents with no date of their own. */
export const STAMP = '2026-12-04T05:00:00.000Z';

/** Fresh fake sources: config, routes and manual. */
export const sources = () => ({ config: readFixture('config.json'), routes: readFixture('routes.json'), manual: readFixture('manual.json') });

export const defaults = () => defaultRules();

export const plan = (s = sources(), now = NOW) => planSeed(s, { now, defaults: defaultRules() });

export const byId = (list, id) => list.find((d) => d._id === id);
export const codes = (warnings) => warnings.map((w) => w.code);
export const blockingCodes = (warnings) => [...new Set(warnings.filter((w) => w.severity === 'blocking').map((w) => w.code))].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));

export function deepFreeze(o) {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/** Paths of every own property whose value is undefined. */
export function undefinedPaths(v, path = '') {
  if (Array.isArray(v)) return v.flatMap((x, i) => undefinedPaths(x, `${path}[${i}]`));
  if (v && typeof v === 'object') return Object.entries(v).flatMap(([k, x]) => (x === undefined ? [`${path}.${k}`] : undefinedPaths(x, `${path}.${k}`)));
  return [];
}
