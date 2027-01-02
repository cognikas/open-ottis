// tools/image/strip-shell.mjs, the image's last step, on a temporary tree shaped like alpine's (symlink cases skipped
// where symlinks cannot be made) or with hard-linked applets; nothing the service runs needs a shell.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveAliases } from './compose-text.js';

const SCRIPT = fileURLToPath(new URL('../../tools/image/strip-shell.mjs', import.meta.url));

function canSymlink() {
  const dir = mkdtempSync(join(tmpdir(), 'ottis-symlink-'));
  try {
    writeFileSync(join(dir, 'a'), 'x');
    symlinkSync('a', join(dir, 'b'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function tree() {
  const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
  for (const d of ['bin', 'sbin', 'usr/bin', 'usr/local/bin']) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
  writeFileSync(join(root, 'usr/local/bin/node'), 'fake node');
  symlinkSync('/bin/busybox', join(root, 'bin/sh'));
  symlinkSync('/bin/busybox', join(root, 'bin/ls'));
  symlinkSync('../../bin/busybox', join(root, 'usr/bin/env'));
  symlinkSync('/bin/busybox', join(root, 'sbin/ifconfig'));
  const script = join(root, 'strip.mjs');
  copyFileSync(SCRIPT, script);
  return { root, script };
}

const run = (script, root) => spawnSync(process.execPath, [script, root], { encoding: 'utf8' });

describe('removing the shell from the image', () => {
  test('busybox and every applet link go, node stays, the script deletes itself', { skip: (process.platform === 'win32' && 'absolute applet links are POSIX paths') || (!canSymlink() && 'symlinks cannot be made here') }, () => {
    const { root, script } = tree();
    try {
      const r = run(script, root);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /busybox and 4 applet link\(s\) removed; no shell left/);
      assert.deepEqual(readdirSync(join(root, 'bin')), []);
      assert.deepEqual(readdirSync(join(root, 'usr/bin')), []);
      assert.ok(existsSync(join(root, 'usr/local/bin/node')));
      assert.ok(!existsSync(script));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('hard-linked applets go too', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      for (const d of ['bin', 'usr/bin', 'usr/local/bin']) mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
      writeFileSync(join(root, 'usr/local/bin/node'), 'fake node');
      writeFileSync(join(root, 'usr/bin/same-bytes'), 'fake busybox'); // the same content, another file: kept
      linkSync(join(root, 'bin/busybox'), join(root, 'bin/sh'));
      linkSync(join(root, 'bin/busybox'), join(root, 'usr/bin/env'));
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      const r = run(script, root);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /busybox and 2 applet link\(s\) removed/);
      assert.deepEqual(readdirSync(join(root, 'bin')), []);
      assert.deepEqual(readdirSync(join(root, 'usr/bin')), ['same-bytes']);
      assert.ok(existsSync(join(root, 'usr/local/bin/node')));
      assert.ok(!existsSync(script), 'it deletes itself');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a shell that is not busybox fails the build', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      for (const d of ['bin', 'usr/bin']) mkdirSync(join(root, d), { recursive: true });
      writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
      writeFileSync(join(root, 'usr/bin/ash'), 'another shell');
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      const r = run(script, root);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /still here: usr.bin.ash/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('no busybox at all (a changed base image) fails the build', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      const r = run(script, root);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /no busybox/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a root other than / or a temp folder is refused before anything is read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      const script = join(dir, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      // A folder that does not exist: even without the check, nothing would be touched.
      const r = run(script, join(homedir(), 'ottis-strip-shell-not-a-root'));
      assert.equal(r.status, 1);
      assert.match(r.stderr, /refusing root/);
      assert.ok(existsSync(script), 'the script did not delete itself');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('nothing at run time needs a shell: exec-form CMD and healthcheck, and no process started by the service', () => {
    const dockerfile = readFileSync(new URL('../../tools/Dockerfile', import.meta.url), 'utf8');
    assert.match(dockerfile, /^CMD \["node", "tools\/server\.ts"\]$/m);
    const lines = dockerfile.trimEnd().split('\n');
    const lastRun = lines.filter((l) => l.startsWith('RUN ')).at(-1);
    assert.equal(lastRun, 'RUN ["node", "/usr/local/lib/ottis-strip-shell.mjs"]', 'the strip is the last RUN, in exec form');
    // as Compose reads it: the healthcheck is an anchor the test tools reuse
    const compose = resolveAliases(readFileSync(new URL('../../docker-compose.yml', import.meta.url), 'utf8'));
    const service = compose.slice(compose.indexOf('\n  ottis-tools:\n'), compose.indexOf('\n  # Smoke test'));
    assert.match(service, /\n {6}test: \['CMD', 'node', '-e', /, 'the healthcheck is exec form, run by node');
    assert.ok(!service.includes('CMD-SHELL'));
    // the listener and the loop run from the same image
    for (const dir of ['../../tools/', '../../tools/defs/', '../../harness/listener/', '../../harness/loop/', '../../harness/prompts/']) {
      for (const f of readdirSync(new URL(dir, import.meta.url)).filter((n) => n.endsWith('.ts') || n.endsWith('.js'))) {
        const src = readFileSync(new URL(`${dir}${f}`, import.meta.url), 'utf8');
        assert.ok(!/node:child_process|['"]child_process['"]/.test(src), `${f} starts no process`);
      }
    }
  });
});
