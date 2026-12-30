// The tools image holds every file its processes import: follows the imports of the service, the listener, the
// loop and the relay and checks each file is named by a COPY line of tools/Dockerfile. Nothing is built.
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
    const glob = /^(.*)\/\*(\.[a-z]+)$/.exec(src);
    if (glob) return posix.dirname(file) === glob[1] && file.endsWith(glob[2]);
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

/** Follows the imports from one file: what it reaches, what the image lacks, the packages it needs. */
function follow(entry) {
  const seen = new Set();
  const todo = [join(ROOT, entry)];
  const missing = [];
  const packages = new Set();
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
      else if (/^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(m[1])) packages.add(m[1]);
    }
  }
  return { reached: new Set([...seen].map(rel)), missing, packages };
}

test('every file tools/server.ts reaches is copied into the image', () => {
  const { reached, missing } = follow('tools/server.ts');
  assert.ok(reached.size > 50, `followed ${reached.size} files`);
  assert.ok(reached.has('harness/box/client.js'), 'the box client is reached');
  assert.ok(reached.has('tools/prompts/summary.ts'), 'the prompts are reached');
  assert.deepEqual(missing, []);
});

for (const [entry, expected] of [
  ['harness/listener/main.js', ['harness/listener/transport.js', 'harness/listener/reads.js', 'tools/events/raw.ts', 'rules/index.js']],
  ['harness/loop/main.js', ['harness/loop/core.js', 'harness/prompts/system.js', 'harness/box/index.js']],
  ['harness/relay/main.js', ['harness/relay/main.js']],
]) {
  test(`every file and package ${entry} reaches is in the image`, () => {
    const { reached, missing, packages } = follow(entry);
    for (const f of expected) assert.ok(reached.has(f), f);
    assert.deepEqual(missing, []);
    // only the production dependencies are installed
    for (const name of packages) assert.ok(name in pkg.dependencies, `${name} is a dependency`);
  });
}

test('the box client’s test hooks stay out of the image', () => {
  assert.ok(!covered('harness/box/testing.js'));
});
