import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readEnv } from '../../scripts/lib/env.mjs';

const FILE = new URL('../fixtures/env/fake.env', import.meta.url);

test('readEnv returns only the listed keys and does not touch process.env', () => {
  const r = readEnv(FILE, ['FAKE_A', 'FAKE_B', 'FAKE_C', 'FAKE_D', 'FAKE_E', 'FAKE_EMPTY', 'FAKE_MISSING']);
  assert.deepEqual(r, {
    FAKE_A: 'alpha',
    FAKE_B: 'has=equals=inside',
    FAKE_C: 'spaced value',
    FAKE_D: 'quoted value',
    FAKE_E: 'hash#inside',
    FAKE_EMPTY: '',
    FAKE_MISSING: undefined,
  });
  assert.equal(process.env.FAKE_A, undefined);
  assert.deepEqual(Object.keys(readEnv(FILE, ['FAKE_A'])), ['FAKE_A']);
});
