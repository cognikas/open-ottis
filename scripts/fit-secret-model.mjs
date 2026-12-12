// Fits the word model of scripts/lib/secrets.mjs from the repo's tracked text and prints its tables:
//   node scripts/fit-secret-model.mjs
// Reads tracked text files only (never refusedPaths, SOUL.md, the lockfile); prints statistics, never text.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { refusedPaths } from './guard-staged.mjs';
import { isScanned, textOf } from './lib/privacy.mjs';
import { CLASS_CONTEXTS, classOf } from './lib/secrets.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const CLASSES = ['L', 'U', 'D', 'S'];
const SEPARATORS = ['-', '_', '/', '+'];
// the model's own tables are not fitted on themselves
const SKIP = new Set(['scripts/lib/secrets.mjs']);

/** A row of counts as levels 0..9: a level d means a probability of about 2^(d - 10). */
const levels = (row) => {
  const sum = row.reduce((a, b) => a + b, 0);
  return row.map((c) => Math.max(0, Math.min(9, Math.round(Math.log2(c / sum) + 10)))).join(',');
};

export function fit(texts) {
  const classes = Object.fromEntries(CLASS_CONTEXTS.map((k) => [k, [1, 1, 1, 1]]));
  const pairs = LETTERS.split('').map(() => new Array(26).fill(1));
  const first = new Array(26).fill(1);
  const separators = [1, 1, 1, 1];
  for (const text of texts) {
    // Class transitions: from runs that look like names, paths and identifiers (12+ characters, not hex).
    for (const m of text.matchAll(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{12,}(?![A-Za-z0-9+/_-])/g)) {
      if (/^[0-9a-f]+$/i.test(m[0])) continue;
      let before = '^^';
      for (const ch of m[0]) {
        const k = classOf(ch);
        classes[before][CLASSES.indexOf(k)] += 1;
        if (k === 'S') separators[SEPARATORS.indexOf(ch)] += 1;
        before = before[1] + k;
      }
    }
    // Letters: word starts and letter pairs inside words (camelCase split, case folded).
    for (const word of text.match(/[A-Za-z]+/g) ?? []) {
      for (const t of word.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) ?? []) {
        const s = t.toLowerCase();
        first[LETTERS.indexOf(s[0])] += 1;
        for (let i = 1; i < s.length; i += 1) pairs[LETTERS.indexOf(s[i - 1])][LETTERS.indexOf(s[i])] += 1;
      }
    }
  }
  return {
    classes: Object.fromEntries(Object.entries(classes).map(([k, row]) => [k, levels(row)])),
    pairs: pairs.map(levels),
    first: levels(first),
    separators: levels(separators),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean);
  const refused = new Set(refusedPaths(tracked).map((r) => r.path));
  const paths = tracked.filter((p) => isScanned(p) && !refused.has(p) && !SKIP.has(p) && p.toLowerCase().split('/').at(-1) !== 'soul.md');
  const texts = [];
  for (const p of paths) {
    try {
      const t = textOf(readFileSync(ROOT + p));
      if (t !== null) texts.push(t);
    } catch {
      // deleted in the working tree
    }
  }
  const t = fit(texts);
  const q = (s) => `'${s}'`;
  console.log(`// fitted from ${texts.length} tracked text files`);
  console.log(`const CLASS_LEVELS = {\n${Object.entries(t.classes).map(([k, v]) => `  '${k}': ${q(v)},`).join('\n')}\n};`);
  console.log(`const PAIR_LEVELS = [\n${t.pairs.map((r) => `  ${q(r)},`).join('\n')}\n];`);
  console.log(`const FIRST_LEVELS = ${q(t.first)};`);
  console.log(`const SEPARATOR_LEVELS = ${q(t.separators)};`);
}
