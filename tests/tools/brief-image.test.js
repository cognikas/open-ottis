// The tools image holds every file the service imports: follows the imports of tools/server.ts and checks each
// file is named by a COPY line of tools/Dockerfile. Nothing is built.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const rel = (abs) => relative(ROOT, abs).split(sep).join('/');

const copies = readFileSync(join(ROOT, 'tools/Dockerfile'), 'utf8')
  .split('\n')
  .filter((l) => l.startsWith('COPY ') && !l.includes('--from'))
  .flatMap((l) => l.slice(5).trim().split(/\s+/).slice(0, -1));

function covered(file) {
  return copies.some((src) => {
    if (src === file) return true;
    if (src.endsWith('/*.ts')) return posix.dirname(file) === src.slice(0, -5) && file.endsWith('.ts');
    return file.startsWith(`${src}/`);
  });
}

function resolveSpec(from, spec) {
  if (spec.startsWith('.')) return join(dirname(from), spec);
  if (spec.startsWith('ottis/')) {
    const target = pkg.exports[`./${spec.slice(6)}`];
    return target ? join(ROOT, target) : null;
  }
  return null; // node: and packages from node_modules
}

test('every file tools/server.ts reaches is copied into the image', () => {
  const seen = new Set();
  const todo = [join(ROOT, 'tools/server.ts')];
  const missing = [];
  while (todo.length) {
    const file = todo.pop();
    if (seen.has(file) || !existsSync(file)) continue;
    seen.add(file);
    const name = rel(file);
    if (!covered(name)) missing.push(name);
    if (!/\.(ts|js|mjs)$/.test(file)) continue;
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:from|import\()\s*['"]([^'"]+)['"]/g)) {
      const target = resolveSpec(file, m[1]);
      if (target) todo.push(target);
    }
  }
  assert.ok(seen.size > 50, `followed ${seen.size} files`);
  assert.ok([...seen].some((f) => rel(f) === 'harness/box/client.js'), 'the box client is reached');
  assert.ok([...seen].some((f) => rel(f) === 'tools/prompts/summary.ts'), 'the prompts are reached');
  assert.deepEqual(missing, []);
});

test('the box client’s test hooks stay out of the image', () => {
  assert.ok(!covered('harness/box/testing.js'));
});
