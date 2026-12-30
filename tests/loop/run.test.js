// The loop runner and the process wiring (harness/loop/run.js, main.js): a fake loop and a recording sleep; offline.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRunner } from '../../harness/loop/run.js';
import { LoopConfigError, readConfig, readSoul, runProcess, systemPrompt } from '../../harness/loop/main.js';
import { buildSystemPrompt } from '../../harness/prompts/system.js';

const T = { idleMs: 100, maxIdleMs: 400, errorBackoffMs: 10, maxErrorBackoffMs: 40 };

/** A loop that plays the script (a step, or a function), then aborts the signal. */
function scripted(steps, ac) {
  let i = 0;
  return {
    async next() {
      if (i >= steps.length) {
        ac.abort();
        return { state: 'idle' };
      }
      const s = steps[i++];
      if (typeof s === 'function') return s();
      return s;
    },
  };
}
const recorder = () => {
  const waits = [];
  return { waits, sleep: async (ms) => void waits.push(ms) };
};

test('idle backs off by doubling to the cap, and a ran resets it', async () => {
  const ac = new AbortController();
  const r = recorder();
  const loop = scripted([{ state: 'idle' }, { state: 'idle' }, { state: 'idle' }, { state: 'idle' }, { state: 'ran' }, { state: 'idle' }], ac);
  const out = await createRunner({ loop, signal: ac.signal, sleep: r.sleep, ...T }).run();
  assert.deepEqual(r.waits, [100, 200, 400, 400, 100]);
  assert.equal(out.halted, null);
  assert.equal(out.counters.ran, 1);
});

test('error backs off from its own base, and success resets it', async () => {
  const ac = new AbortController();
  const r = recorder();
  const e = { state: 'error', reason: 'x' };
  const loop = scripted([e, e, e, e, { state: 'idle' }, e], ac);
  const out = await createRunner({ loop, signal: ac.signal, sleep: r.sleep, ...T }).run();
  assert.deepEqual(r.waits, [10, 20, 40, 40, 100, 10]);
  assert.equal(out.counters.errors, 5);
});

test('paused waits with the idle backoff', async () => {
  const ac = new AbortController();
  const r = recorder();
  const loop = scripted([{ state: 'paused' }, { state: 'paused' }], ac);
  const out = await createRunner({ loop, signal: ac.signal, sleep: r.sleep, ...T }).run();
  assert.deepEqual(r.waits, [100, 200]);
  assert.equal(out.counters.paused, 2);
});

test('halted stops the runner with the reason, and the process exits 1', async () => {
  const ac = new AbortController();
  const lines = [];
  const loop = scripted([{ state: 'ran' }, { state: 'halted', reason: 'definitions-changed' }], ac);
  const code = await runProcess({ loop, signal: ac.signal, log: (l) => lines.push(l), timing: T, sleep: async () => {} });
  assert.equal(code, 1);
  assert.equal(lines.at(-1).halted, 'definitions-changed');
});

test('a signal ends the process with exit 0', async () => {
  const ac = new AbortController();
  const code = await runProcess({ loop: scripted([{ state: 'ran' }], ac), signal: ac.signal, log: () => {}, timing: T, sleep: async () => {} });
  assert.equal(code, 0);
});

test('a signal during a wait ends it at once', async () => {
  const ac = new AbortController();
  let calls = 0;
  const loop = { next: async () => (calls++, { state: 'idle' }) };
  const p = createRunner({ loop, signal: ac.signal, sleep: () => new Promise(() => {}), ...T }).run();
  await new Promise((r) => setImmediate(r));
  ac.abort();
  const out = await p;
  assert.equal(calls, 1);
  assert.equal(out.halted, null);
});

test('a signal during an event lets it finish, then stops', async () => {
  const ac = new AbortController();
  let finished = false;
  let release;
  const loop = {
    next: () => new Promise((resolve) => {
      release = () => {
        finished = true;
        resolve({ state: 'ran' });
      };
    }),
  };
  const p = createRunner({ loop, signal: ac.signal, sleep: async () => {}, ...T }).run();
  await new Promise((r) => setImmediate(r));
  ac.abort();
  let settled = false;
  p.then(() => (settled = true));
  await new Promise((r) => setImmediate(r));
  assert.equal(settled, false);
  release();
  const out = await p;
  assert.equal(finished, true);
  assert.equal(out.counters.ran, 1);
});

test('a thrown next() is an error and the runner survives', async () => {
  const ac = new AbortController();
  const r = recorder();
  const lines = [];
  const loop = scripted([() => { throw new Error('secret text from somewhere'); }, { state: 'ran' }], ac);
  const out = await createRunner({ loop, signal: ac.signal, sleep: r.sleep, log: (l) => lines.push(l), ...T }).run();
  assert.equal(out.counters.thrown, 1);
  assert.deepEqual(r.waits.slice(0, 1), [10]);
  assert.ok(!JSON.stringify(lines).includes('secret'));
});

test('logs hold only codes, never the text of an error', async () => {
  const ac = new AbortController();
  const lines = [];
  const loop = scripted([{ state: 'paused' }, { state: 'error', reason: 'tools-unavailable', text: 'hello Carlos' }, { state: 'halted', reason: 'definitions-changed' }], ac);
  await runProcess({ loop, signal: ac.signal, log: (l) => lines.push(l), timing: T, sleep: async () => {} });
  const all = JSON.stringify(lines);
  assert.ok(!all.includes('hello'));
  assert.ok(all.includes('tools-unavailable'));
});

test('the soul file is read once, placed first, and absent means no soul', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-soul-'));
  try {
    const file = join(dir, 'soul.txt');
    writeFileSync(file, 'FAKE SOUL LINE\n');
    const soul = readSoul(file);
    const system = systemPrompt(soul);
    assert.ok(system.startsWith('FAKE SOUL LINE'));
    assert.equal(system, buildSystemPrompt({ soul: 'FAKE SOUL LINE' }));
    writeFileSync(file, 'CHANGED');
    assert.ok(systemPrompt(soul).startsWith('FAKE SOUL LINE'), 'read once: a later change is not seen');
    assert.equal(systemPrompt(readSoul(null)), buildSystemPrompt({}));
    assert.throws(() => readSoul(join(dir, 'missing.txt')), LoopConfigError);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readConfig: defaults, and errors name the variable only', () => {
  const ok = { OTTIS_LOOP_TOOLS_URL: 'http://127.0.0.1:1', OTTIS_LOOP_TOKEN_FILE: '/t', OTTIS_LOOP_MONGO_URL: 'mongodb://127.0.0.1:27017/?directConnection=true', OTTIS_LOOP_MONGO_PASSWORD_FILE: '/p' };
  const c = readConfig(ok);
  assert.equal(c.db, 'ottis');
  assert.equal(c.soulFile, null);
  assert.throws(() => readConfig({ ...ok, OTTIS_LOOP_TOKEN_FILE: '' }), /OTTIS_LOOP_TOKEN_FILE/);
  assert.throws(() => readConfig({ ...ok, OTTIS_LOOP_MONGO_URL: 'mongodb://u:pw@h:1/' }), (e) => e instanceof LoopConfigError && !e.message.includes('pw'));
  assert.throws(() => readConfig({ ...ok, OTTIS_LOOP_DB: 'other' }), /OTTIS_LOOP_DB/);
});

test('an unknown state backs off like an error and does not spin', async () => {
  const ac = new AbortController();
  const r = recorder();
  const loop = scripted([{ state: 'weird' }, undefined, { state: 'weird' }], ac);
  await createRunner({ loop, signal: ac.signal, sleep: r.sleep, ...T }).run();
  assert.deepEqual(r.waits, [10, 20, 40]);
});

test('zero, negative and NaN timings are clamped to at least 1 ms', async () => {
  const ac = new AbortController();
  const r = recorder();
  const loop = scripted([{ state: 'idle' }, { state: 'idle' }, { state: 'error' }, { state: 'error' }], ac);
  await createRunner({ loop, signal: ac.signal, sleep: r.sleep, idleMs: 0, maxIdleMs: -5, errorBackoffMs: NaN, maxErrorBackoffMs: 0 }).run();
  assert.ok(r.waits.length > 0 && r.waits.every((w) => w >= 1));
});

test('an empty soul file is a config error', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loop-soul-'));
  try {
    const file = join(dir, 'empty.txt');
    writeFileSync(file, '  \n');
    assert.throws(() => readSoul(file), /OTTIS_SOUL_FILE is empty/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readConfig accepts the Mongo URL forms the 2B kit uses', () => {
  const base = { OTTIS_LOOP_TOOLS_URL: 'http://127.0.0.1:1', OTTIS_LOOP_TOKEN_FILE: '/t', OTTIS_LOOP_MONGO_PASSWORD_FILE: '/p' };
  for (const url of ['mongodb://127.0.0.1:27017/?directConnection=true', 'mongodb://127.0.0.1:27017', 'mongodb://mongo:27017/', 'mongodb://100.64.0.1:27017/?directConnection=true&appName=ottis-loop']) {
    assert.equal(readConfig({ ...base, OTTIS_LOOP_MONGO_URL: url }).mongoUrl, url);
  }
});
