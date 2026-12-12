// planSeed is pure: the same inputs give the same output, inputs are not changed, and it never
// reads the disk, the network or the clock.
import { describe, test, mock, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { readFileSync, readdirSync } from 'node:fs';
import { planSeed } from '../../seed/index.js';
import { NOW, deepFreeze, defaults, plan, sources } from './helpers.js';

const SEED = new URL('../../seed/', import.meta.url);
// The modules planSeed runs on. checks.js, diff.js and report.js are pure too, but checks.js
// imports the loader (db/load-policy.js, which hashes with node:crypto).
const PLAN_MODULES = ['plan.js', 'util.js', 'mask.js'];

describe('seed: determinism', () => {
  test('the same sources and options give the same plan', () => {
    assert.deepEqual(plan(), plan());
    assert.equal(JSON.stringify(plan()), JSON.stringify(plan()));
  });

  test('inputs are not mutated (deep-frozen sources and defaults are accepted)', () => {
    const s = deepFreeze(sources());
    const d = deepFreeze(defaults());
    const before = JSON.stringify(s);
    planSeed(s, { now: NOW, defaults: d });
    assert.equal(JSON.stringify(s), before);
  });

  test('a dry run on another day gives identical documents (no _id or date from the run time)', () => {
    const today = plan(sources(), NOW);
    const months = plan(sources(), '2027-03-01T10:00:00.000Z');
    assert.deepEqual(months.docs, today.docs);
    assert.deepEqual(months.provenance, today.provenance);
    assert.deepEqual(planSeed(sources(), { defaults: defaults() }).docs, today.docs, 'now is optional');
  });

  test('bad options are refused', () => {
    assert.throws(() => planSeed(sources(), { now: 'yesterday', defaults: defaults() }), /now/);
    assert.throws(() => planSeed(sources(), { now: NOW }), /defaults/);
    assert.throws(() => planSeed({ routes: sources().routes }, { now: NOW, defaults: defaults() }), /config/);
  });
});

describe('seed: no disk, no network, no clock', () => {
  test('the plan modules import only each other: no node builtins, no packages', () => {
    for (const f of PLAN_MODULES) {
      const src = readFileSync(new URL(f, SEED), 'utf8');
      const specs = [...src.matchAll(/^\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/gm), ...src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
      for (const s of specs) assert.ok(PLAN_MODULES.includes(s.replace(/^\.\//, '')), `${f} imports ${s}`);
      assert.doesNotMatch(src, /\brequire\(|\bprocess\.|\bfetch\(|Date\.now\(|new Date\(\s*\)|Math\.random\(/, f);
    }
  });

  test('every seed module is listed above or known to import only pure code', () => {
    const files = readdirSync(SEED).filter((f) => f.endsWith('.js')).sort();
    assert.deepEqual(files, ['checks.js', 'diff.js', 'index.js', 'mask.js', 'plan.js', 'report.js', 'util.js']);
    for (const f of ['checks.js', 'diff.js', 'report.js', 'index.js']) {
      const src = readFileSync(new URL(f, SEED), 'utf8');
      assert.doesNotMatch(src, /from\s+['"](?:node:)?(?:fs|fs\/promises|net|http|https|child_process|dns|tls)['"]|from\s+['"]mongodb['"]/, f);
      assert.doesNotMatch(src, /\bprocess\.|\bfetch\(|Date\.now\(|new Date\(\s*\)/, f);
    }
  });

  test('planSeed runs with the disk, the network and the clock trapped', () => {
    const trap = (name) => () => {
      throw new Error(`planSeed touched ${name}`);
    };
    const mocks = [
      ...['readFileSync', 'readFile', 'writeFileSync', 'writeFile', 'openSync', 'open', 'readdirSync', 'statSync', 'existsSync'].map((m) => mock.method(fs, m, trap(`fs.${m}`))),
      ...['readFile', 'writeFile', 'open', 'readdir'].map((m) => mock.method(fsp, m, trap(`fs/promises.${m}`))),
      mock.method(net, 'connect', trap('net.connect')),
      mock.method(net, 'createConnection', trap('net.createConnection')),
      mock.method(http, 'request', trap('http.request')),
      mock.method(https, 'request', trap('https.request')),
      mock.method(globalThis, 'fetch', trap('fetch')),
      mock.method(Date, 'now', trap('Date.now')),
      mock.method(Math, 'random', trap('Math.random')),
    ];
    const s = sources();
    const d = defaults();
    after(() => mocks.forEach((m) => m.mock.restore()));
    const p = planSeed(s, { now: NOW, defaults: d });
    assert.ok(p.docs.chats.length > 0);
    for (const m of mocks) assert.equal(m.mock.callCount(), 0);
    mocks.forEach((m) => m.mock.restore());
  });
});
