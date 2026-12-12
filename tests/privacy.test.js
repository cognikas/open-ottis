// Privacy guard: no real WhatsApp id, phone number or secret-looking string in any text file git knows about
// (tracked, or untracked and not ignored). Only the fake shapes the fixtures use pass: zero-padded ids, +00 numbers.
// Patterns: scripts/lib/privacy.mjs, scripts/lib/secrets.mjs. A failure names the file and line, never the value.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isScanned, realData, textOf } from '../scripts/lib/privacy.mjs';
import { secretData } from '../scripts/lib/secrets.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function repoFiles() {
  const out = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' });
  return [...new Set(out.split('\0').filter(Boolean))].filter(isScanned);
}

function readTextFile(path) {
  let buf;
  try {
    buf = readFileSync(ROOT + path);
  } catch (e) {
    if (e.code === 'ENOENT') return null; // tracked but deleted in the working tree
    throw e;
  }
  return textOf(buf);
}

describe('privacy guard', () => {
  test('the patterns: real shapes are caught, fake shapes and other content pass', () => {
    // Built at run time, so this file holds no real-looking value itself.
    const d = (n, digit = '5') => digit.repeat(n);
    const real = [
      `${d(12)}@c.us`,
      `${d(18)}@g.us`,
      `${d(15)}@lid`,
      `${d(11)}@s.whatsapp.net`,
      `${d(10)}-${d(10)}@g.us`,
      `+${d(11)}`,
      `+1 (${d(3)}) ${d(3)}-${d(4)}`,
      `+51 ${d(3)} ${d(3)} ${d(3)}`,
      `+00 ${d(3)} ${d(3)} ${d(4)}`,
      d(10),
      `id ${d(16)} here`,
      `call ${d(3)} ${d(3)} ${d(3)}`,
      `${d(3)}-${d(3)}-${d(4)}`,
      d(9),
      `person:${d(9)}`,
      `person:${d(3)}-${d(3)}-${d(3)}`,
      `chat:x-${d(3)} ${d(3)} ${d(3)}`,
      `grant:${['2026', '1205'].join('')}-${d(9)}`,
      `on ${['2026', '12', '05'].join('-')} ${d(3)} ${d(3)} ${d(3)}`,
    ];
    for (const s of real) assert.ok(realData(s).length >= 1, `caught: ${s.length} chars`);
    const fake = [
      '000000000000099@lid',
      '00000000098@c.us',
      '120363000000000001@g.us',
      '000000000001@s.whatsapp.net',
      '+00 000 000 0001',
      '000000000000099',
      '0000000000',
      `true_120363000000000001@g.us_AAAA${d(20, '0')}1_000000000000010@lid`,
      `sha512-ab${d(12, '7')}cd==`,
      `${d(12, '7')}abcdef`,
      '2026-12-05T13:00:00.000Z',
      'i+1, a + 2, x+12345678',
      `+${d(4)}`,
      'call 000 000 0001',
      '000-000-001',
      'on 2026-12-04 23:08, counts 41 41 0 0 0 6, version 1.2.3',
      '000000001',
      'person:000000001',
      'person:000-000-0001',
      'chat:00-000-000-001',
      'grant:20261205-fake-route',
      'grant:20261205-1430',
      'relay:20261205-001',
      'at 10:30:00, port 127.0.0.1:4784:4784',
    ];
    for (const s of fake) assert.deepEqual(realData(s), [], s);
  });

  test('UTF-16 with a byte-order mark is read as text, not skipped as binary', () => {
    const text = `x ${'5'.repeat(12)}@c.us`;
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    assert.equal(textOf(le), text);
    assert.equal(textOf(be), text);
    assert.equal(textOf(Buffer.from(text, 'utf16le')), null, 'without a mark: binary (a new one is refused at commit)');
  });

  test('the seed fixtures are among the files scanned (none is git-ignored)', () => {
    const files = new Set(repoFiles());
    const dir = new URL('fixtures/seed/', import.meta.url);
    const names = readdirSync(dir);
    assert.ok(names.length >= 3);
    for (const name of names) assert.ok(files.has(`tests/fixtures/seed/${name}`), name);
  });

  test('the panel is scanned too (its sources, not its build output)', () => {
    const files = repoFiles();
    assert.ok(files.includes('panel/package.json'), 'panel/package.json is scanned');
    assert.ok(files.some((f) => f.startsWith('panel/lib/server/')), 'the panel server modules are scanned');
    assert.ok(files.some((f) => f.startsWith('panel/app/')), 'the panel pages are scanned');
    assert.ok(!files.some((f) => f.startsWith('panel/.next/')), 'the build output is git-ignored');
  });

  test('every text file in the repo holds fake ids and numbers only', () => {
    const files = repoFiles();
    assert.ok(files.length > 50, `git lists the repo files (${files.length})`);
    const bad = [];
    for (const path of files) {
      const text = readTextFile(path);
      if (text === null) continue;
      for (const { kind, line, length } of realData(text)) bad.push(`${path}:${line}: ${kind} (${length} digits/chars)`);
    }
    assert.deepEqual(bad, []);
  });

  test('every text file in the repo holds no secret-looking string', () => {
    const bad = [];
    for (const path of repoFiles()) {
      const text = readTextFile(path);
      if (text === null) continue;
      for (const { kind, line, length } of secretData(text)) bad.push(`${path}:${line}: ${kind} (${length} chars)`);
    }
    assert.deepEqual(bad, []);
  });
});
