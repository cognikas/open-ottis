// readEnv(path, keys): returns only the listed .env keys (undefined when missing), without writing
// to process.env. Format: KEY=VALUE per line; blank and "#" lines ignored; the value is everything
// after the first "=", minus one pair of matching quotes; no inline comments.
import { readFileSync } from 'node:fs';

export function parseEnv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.endsWith(value[0])) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** @param {string|URL} path  @param {string[]} keys */
export function readEnv(path, keys) {
  const all = parseEnv(readFileSync(path, 'utf8'));
  return Object.fromEntries(keys.map((k) => [k, all[k]]));
}
