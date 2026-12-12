// Public API of the rules engine (docs/phase-1.md §2 to §6).
import wake from './defaults/wake.json' with { type: 'json' };
import deliver from './defaults/deliver.json' with { type: 'json' };
import relay from './defaults/relay.json' with { type: 'json' };
import send from './defaults/send.json' with { type: 'json' };
import changeConfig from './defaults/change-config.json' with { type: 'json' };
import waAdmin from './defaults/wa-admin.json' with { type: 'json' };

// engine core
export { decide, compareRules, interpolate } from './engine.js';
export { evaluate, getPath, TEXT } from './condition.js';
export { validateRuleset, isCatchAll } from './ruleset.js';
export { buildDirectory, isGrantActive } from './directory.js';
export { resolveActor } from './trust.js';
export { validateDoc, ENTITIES, ACTIONS } from './schemas.js';

// gate
export { wakeRequest, deliverRequest, messageKey, toSeconds, isTrivial, isCaptionedImage } from './gate.js';

// routing
export {
  findChat,
  routesBySession,
  checkDirectory,
  planAddChat,
  planSetRoute,
  planCloseRoute,
  planAddGuidance,
  relayRequest,
  sendRequest,
  DIRECTIONS,
} from './routing.js';

const DEFAULTS = Object.freeze({ wake, deliver, relay, send, 'change-config': changeConfig, 'wa-admin': waAdmin });

/**
 * The default rules (rules/defaults/*.json), a fresh copy each call; some values are seed placeholders.
 * @param {string} [action]  one action's rules only
 */
export function defaultRules(action) {
  if (action !== undefined && !Object.hasOwn(DEFAULTS, action)) throw new TypeError(`defaultRules: unknown action "${action}"`);
  return structuredClone(action === undefined ? Object.values(DEFAULTS).flat() : DEFAULTS[action]);
}
