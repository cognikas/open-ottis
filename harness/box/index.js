// The box client (docs/phase-2b.md §8): the one way the tools service and the loop call the local model box.
// Imported as 'ottis/harness/box'; the behaviour is in client.js. createBoxClient takes production options
// only (addresses and key file from process.env); the test hooks live in testing.js, not exported.
// Throws only on a bad setup (BoxConfigError names the variable, never its value; TypeError).
import { BoxConfigError, DOCKER_KEY_FILE } from './config.js';
import { BOX_ERROR_CODES, makeBoxClient } from './client.js';
import { BOX_KINDS, MAX_PROMPT_TOKENS, MODEL } from './settings.js';

export { BoxConfigError, BOX_ERROR_CODES, BOX_KINDS, DOCKER_KEY_FILE, MAX_PROMPT_TOKENS };
export const BOX_MODEL = MODEL;

const OPTIONS = new Set(['boxState', 'raiseAlert', 'holder', 'log']);

/**
 * @param {import('./client.js').BoxClientOptions} options
 */
export function createBoxClient(options) {
  for (const k of Object.keys(options ?? {})) {
    if (!OPTIONS.has(k)) {
      const name = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/.test(k) ? k : 'that option';
      throw new TypeError(`createBoxClient does not take ${name} (test hooks live in harness/box/testing.js)`);
    }
  }
  return makeBoxClient(options, { env: process.env });
}
