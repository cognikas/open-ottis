// tools/image/strip-shell.mjs, the image's last step, on a temporary tree shaped like alpine's (symlink cases skipped
// where symlinks cannot be made) or with hard-linked applets; a copy outside the temp folder, or an argument, is refused;
// nothing the service runs needs a shell.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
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

// The script takes its root from where it sits: each test runs a copy placed in its temporary tree.
const run = (script, { args = [], env } = {}) =>
  spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...(env && { env: { ...process.env, ...env } }) });

describe('removing the shell from the image', () => {
  test('busybox and every applet link go, node stays, the script deletes itself', { skip: (process.platform === 'win32' && 'absolute applet links are POSIX paths') || (!canSymlink() && 'symlinks cannot be made here') }, () => {
    const { root, script } = tree();
    try {
      const r = run(script);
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
      const r = run(script);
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
      const r = run(script);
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
      const r = run(script);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /no busybox/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a copy outside the temp folder is refused before anything is read', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      // The same copy, with the OS temp folder pointed elsewhere: the copy's folder is no longer inside it.
      const elsewhere = join(root, 'elsewhere');
      mkdirSync(elsewhere);
      const r = run(script, { env: { TMPDIR: elsewhere, TMP: elsewhere, TEMP: elsewhere } });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /refusing to run from/);
      assert.ok(existsSync(join(root, 'bin/busybox')), 'busybox is untouched');
      assert.ok(existsSync(script), 'the script did not delete itself');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('an argument is refused before anything is read', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      const r = run(script, { args: [root] });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /takes no arguments/);
      assert.ok(existsSync(join(root, 'bin/busybox')), 'busybox is untouched');
      assert.ok(existsSync(script), 'the script did not delete itself');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the copy in the repo is refused', { skip: SCRIPT.startsWith(realpathSync(tmpdir()) + sep) && 'the checkout is inside the temp folder' }, () => {
    const r = run(SCRIPT);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to run from/);
    assert.ok(existsSync(SCRIPT), 'the script did not delete itself');
  });

  test('run from stdin, it refuses before anything is read', () => {
    const root = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      mkdirSync(join(root, 'bin'));
      writeFileSync(join(root, 'bin/busybox'), 'fake busybox');
      // Its folder would be the working directory, here a temp tree.
      const r = spawnSync(process.execPath, ['--input-type=module'], { input: readFileSync(SCRIPT, 'utf8'), cwd: root, encoding: 'utf8' });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /run it as a file/);
      assert.ok(existsSync(join(root, 'bin/busybox')), 'busybox is untouched');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('a folder of the tree that links outside it is refused, and nothing outside is touched', () => {
    const base = mkdtempSync(join(tmpdir(), 'ottis-strip-'));
    try {
      const root = join(base, 'tree');
      const outside = join(base, 'outside');
      mkdirSync(root);
      mkdirSync(join(outside, 'bin'), { recursive: true });
      writeFileSync(join(outside, 'bin/busybox'), 'fake busybox');
      linkSync(join(outside, 'bin/busybox'), join(outside, 'bin/sh'));
      symlinkSync(join(outside, 'bin'), join(root, 'bin'), 'junction'); // a junction on Windows needs no privilege
      const script = join(root, 'strip.mjs');
      copyFileSync(SCRIPT, script);
      const r = run(script);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /leads outside/);
      assert.deepEqual(readdirSync(join(outside, 'bin')).sort(), ['busybox', 'sh']);
      assert.ok(existsSync(script), 'the script did not delete itself');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('a copy reached through a link is judged by its real folder, even with --preserve-symlinks-main', () => {
    // From the real temp folder (macOS's is behind /var -> /private/var), so only the real path of the copy refuses it.
    const base = mkdtempSync(join(realpathSync(tmpdir()), 'ottis-strip-'));
    try {
      // The temp folder is `zone`; the copy sits outside it and is reached through a link inside it.
      const zone = join(base, 'zone');
      const outside = join(base, 'outside');
      mkdirSync(zone);
      mkdirSync(join(outside, 'bin'), { recursive: true });
      writeFileSync(join(outside, 'bin/busybox'), 'fake busybox');
      copyFileSync(SCRIPT, join(outside, 'strip.mjs'));
      symlinkSync(outside, join(zone, 'link'), 'junction');
      const r = spawnSync(process.execPath, ['--preserve-symlinks-main', join(zone, 'link', 'strip.mjs')], {
        encoding: 'utf8',
        env: { ...process.env, TMPDIR: zone, TMP: zone, TEMP: zone },
      });
      assert.equal(r.status, 1);
      assert.match(r.stderr, /refusing to run from/);
      assert.ok(existsSync(join(outside, 'bin/busybox')), 'busybox is untouched');
      assert.ok(existsSync(join(outside, 'strip.mjs')), 'the script did not delete itself');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('the script runs against / only from the path the Dockerfile copies it to', () => {
    const dockerfile = readFileSync(new URL('../../tools/Dockerfile', import.meta.url), 'utf8');
    const copy = /^COPY tools\/image\/strip-shell\.mjs (\S+)$/m.exec(dockerfile);
    assert.ok(copy, 'the Dockerfile copies the script');
    assert.ok(readFileSync(SCRIPT, 'utf8').includes(`const IMAGE_COPY = '${copy[1]}';`), `IMAGE_COPY is ${copy[1]}`);
    assert.ok(dockerfile.includes(`RUN ["node", "${copy[1]}"]`), 'and the build runs that copy');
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
