// Shared by tests/rules/*.test.js (not a test file itself).
import { readFileSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);

export const readText = (path) => readFileSync(new URL(path, ROOT), 'utf8');
export const readJson = (path) => JSON.parse(readText(path));
export const fixture = (path) => readJson(`tests/fixtures/${path}`);

export function deepFreeze(o) {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

// Same guard as tests/model/schemas.test.js: fake WhatsApp ids are zeros plus up to three digits
// (groups keep the 120363 prefix); fake phone numbers use the +00 country code.
const FAKE_WA_ID = /^(120363)?0+[1-9][0-9]{0,2}@(g\.us|c\.us|lid)$/;

/** WhatsApp ids and phone numbers in a text that are not fake. */
export function nonFakeData(text) {
  const bad = [];
  for (const m of text.match(/(?<![0-9-])[0-9-]+@(g\.us|c\.us|lid)/g) || []) if (!FAKE_WA_ID.test(m)) bad.push(m);
  for (const m of text.match(/\+[0-9][0-9 ]*/g) || []) if (!m.startsWith('+00 ')) bad.push(m.trim());
  return bad;
}
