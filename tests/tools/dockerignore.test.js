// The build context of panel/Dockerfile and tools/Dockerfile (.dockerignore), read with Docker's rules. Every COPY
// source must be admitted, and what must never enter an image must not be. Nothing is built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

function toRegex(pattern) {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          re += '(?:.*/)?';
        } else re += '.*';
      } else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function parseIgnore(text) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const negated = l.startsWith('!');
      let p = negated ? l.slice(1).trim() : l;
      p = posix.normalize(p.replace(/^\/+/, '')).replace(/\/$/, '');
      return { negated, re: toRegex(p) };
    });
}

const rules = parseIgnore(readFileSync(join(ROOT, '.dockerignore'), 'utf8'));

/** True when the path is in the build context. */
function admitted(path) {
  const parts = path.split('/');
  let excluded = false;
  for (const { negated, re } of rules) {
    let match = re.test(path);
    for (let i = 1; !match && i < parts.length; i++) match = re.test(parts.slice(0, i).join('/'));
    if (match) excluded = !negated;
  }
  return !excluded;
}

function filesUnder(rel) {
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) return [];
  if (statSync(abs).isFile()) return [rel];
  return readdirSync(abs).flatMap((n) => (n === 'node_modules' || n === '.next' || n === '.git' ? [] : filesUnder(`${rel}/${n}`)));
}

/** The COPY sources (not from another stage) of a Dockerfile, globs of a final "*.ext" expanded. */
function sources(dockerfile) {
  return readFileSync(join(ROOT, dockerfile), 'utf8')
    .split('\n')
    .filter((l) => /^COPY\s/.test(l) && !l.includes('--from'))
    .flatMap((l) => l.slice(5).trim().split(/\s+/).filter((t) => !t.startsWith('--')).slice(0, -1));
}

function expand(src) {
  const m = /^(.*)\/\*(\.[a-z]+)$/.exec(src);
  if (m) return filesUnder(m[1]).filter((f) => posix.dirname(f) === m[1] && f.endsWith(m[2]));
  return filesUnder(src);
}

test('the rules read as Docker reads them (the last match wins, a parent folder counts)', () => {
  assert.equal(admitted('package.json'), true);
  assert.equal(admitted('random.txt'), false);
  assert.equal(admitted('panel/lib/server/x.ts'), true);
  assert.equal(admitted('panel/notes.md'), false, 'a later pattern excludes again');
});

for (const dockerfile of ['tools/Dockerfile', 'panel/Dockerfile']) {
  test(`every COPY source of ${dockerfile} is in the build context`, () => {
    const lacking = [];
    for (const src of sources(dockerfile)) {
      const files = expand(src);
      if (files.length === 0) lacking.push(`${src}: nothing there`);
      else if (/\.[a-z]+$/.test(src) && !src.includes('*')) {
        if (!admitted(src)) lacking.push(`${src}: not admitted`);
      } else if (!files.some(admitted)) lacking.push(`${src}: no file admitted`);
    }
    assert.deepEqual(lacking, []);
  });
}

test('an image with its shell stripped resets the base ENTRYPOINT (a shell script) after the strip', () => {
  const lines = readFileSync(join(ROOT, 'tools/Dockerfile'), 'utf8').split('\n').map((l) => l.trim());
  const strip = lines.findIndex((l) => l.startsWith('RUN') && l.includes('ottis-strip-shell.mjs'));
  const reset = lines.findIndex((l) => /^ENTRYPOINT\s+\[\s*\]$/.test(l));
  assert.ok(strip > 0, 'tools/Dockerfile strips the shell');
  assert.ok(reset > strip, 'ENTRYPOINT [] comes after the strip, so the CMD runs node directly');
  assert.equal(lines.filter((l) => l.startsWith('ENTRYPOINT')).length, 1, 'no other ENTRYPOINT');
});

test('secrets, data, local files, the soul file and the tests never enter the context', () => {
  for (const p of ['.env', '.env.local', 'data/x.json', 'seed/manual.local.json', 'panel/x.local.ts', 'SOUL.md', 'tests/tools/helpers.js', 'tests/loop/core.test.js', '.git/config', 'harness/box/testing.js', 'scripts/lib/looptest/world.mjs', 'scripts/loop-2b.mjs', 'harness/loop/README.md', 'harness/loop/x.local.js', 'harness/triage/x.js']) {
    assert.equal(admitted(p), false, p);
  }
  assert.equal(admitted('scripts/lib/env.mjs'), true);
  for (const f of ['listener/main.js', 'loop/core.js', 'loop/main.js', 'prompts/system.js', 'relay/main.js']) assert.equal(admitted(`harness/${f}`), true, f);
  for (const f of ['index.js', 'client.js', 'config.js', 'settings.js', 'state.js', 'transport.js']) assert.equal(admitted(`harness/box/${f}`), true, f);
});
