// YAML scalar anchors and aliases in a compose file read as text, resolved as Compose reads them: `&name value`
// marks a value (to the end of its line), `*name` as a whole value uses it. The compose tests read the files as text;
// with this they see the values Compose sees.
import assert from 'node:assert/strict';

const NAME = '[a-z][a-z0-9-]*';
const ANCHOR = new RegExp(`&(${NAME}) (\\S[^\\n]*)$`, 'gm');
const ANCHOR_MARK = new RegExp(`&${NAME} (?=\\S)`, 'g');
const ALIAS = new RegExp(`\\*(${NAME})$`, 'gm');

/** The anchors a text defines: name to value. @param {string} text */
export const anchorsOf = (text) => new Map([...text.matchAll(ANCHOR)].map((m) => [m[1], m[2]]));

/** The text with every alias replaced by its anchor's value and every anchor's mark dropped. @param {string} text */
export function resolveAliases(text) {
  const anchors = anchorsOf(text);
  return text.replace(ANCHOR_MARK, '').replace(ALIAS, (_, name) => {
    assert.ok(anchors.has(name), `*${name} has an anchor`);
    return anchors.get(name);
  });
}
