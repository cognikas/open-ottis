// Test-only: the box client with its test hooks (tests/box/, tests/db/box-lease.test.js). Not exported by
// the package, and refuses NODE_ENV=production. Production code imports 'ottis/harness/box'.
import { makeBoxClient } from './client.js';

/**
 * @param {import('./client.js').BoxClientOptions & Partial<import('./client.js').BoxClientHooks>} options
 */
export function createBoxClientForTests(options) {
  if (process.env.NODE_ENV === 'production') throw new Error('createBoxClientForTests is for tests only');
  const { env = {}, lookup, now, sleep, setInterval, clearInterval, timeoutsMs, ...rest } = options;
  return makeBoxClient(rest, { env, lookup, now, sleep, setInterval, clearInterval, timeoutsMs });
}
