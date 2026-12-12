// Pre-commit guard (husky), on the staged content only (the index), not the working tree:
// 1. refuses staged secret or local-only files: .env* (except .env.example), *.local.*, *.key *.pem
//    *.p12 *.pfx, anything under data/;
// 2. reads every added/copied/modified/renamed path; an unreadable one, or a NEW binary outside
//    BINARY_ALLOWED, refuses the commit; UTF-16 text with a BOM is decoded first;
// 3. scans for real-looking WhatsApp ids and phone numbers (scripts/lib/privacy.mjs);
// 4. scans for secrets (scripts/lib/secrets.mjs): ottis_ tokens, the auth secret's base64 shape,
//    random-looking base64/hex runs (bound 2^-20; UUIDs, named digests and GitHub Actions commit
//    pins pass), and any *_PASSWORD or *_SECRET value in .env.example.
// pnpm-lock.yaml and node_modules are not read. Prints paths, lines and kinds only, never values.
// Exit 1 when anything is refused. Bypassable (--no-verify, HUSKY=0); CI is the backstop
// (docs/phase-1-g.md, A08).
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isScanned, realData, textOf } from './lib/privacy.mjs';
import { secretData } from './lib/secrets.mjs';

/** The staged paths this repo never commits, with the reason. */
export function refusedPaths(paths) {
  const out = [];
  for (const path of paths) {
    const parts = path.toLowerCase().split('/');
    const name = parts.at(-1);
    if (name.startsWith('.env') && name !== '.env.example') out.push({ path, why: '.env files hold secrets' });
    else if (/\.local\./.test(name)) out.push({ path, why: '*.local.* files are local-only' });
    else if (/\.(key|pem|p12|pfx)$/.test(name)) out.push({ path, why: 'keys and certificates stay out of the repo' });
    else if (parts.slice(0, -1).includes('data')) out.push({ path, why: 'data/ holds local state' });
  }
  return out;
}

// New binary files allowed by path: the panel's icons and images.
const BINARY_ALLOWED = /^panel\/(?:app|public)\/(?:[a-z0-9-]+\/)*[a-z0-9._-]+\.(?:ico|png|jpe?g|gif|webp|avif)$/i;
export const isAllowedBinary = (path) => BINARY_ALLOWED.test(path);

// ---- secrets in content: scripts/lib/secrets.mjs (the patterns, the word model and its bound) ----
export { secretData };

// ---- .env.example: names only, never values ----------------------------------------------------
const ENV_SECRET_KEY = /^\s*(?:#\s*)?(?:export\s+)?([A-Za-z0-9_]*_(?:PASSWORD|SECRET))\s*=(.*)$/;

/** Lines of an .env.example that give a *_PASSWORD or *_SECRET key a value (commented out or not). */
export function envExampleFindings(text) {
  const found = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const m = ENV_SECRET_KEY.exec(line);
    if (!m) return;
    let value = m[2].trim();
    if (value.startsWith('#')) value = ''; // only a comment after the "="
    value = value.replace(/^(['"])(.*)\1$/, '$2').trim();
    if (value) found.push({ kind: `value for ${m[1]}`, line: i + 1 });
  });
  return found;
}

const isEnvExample = (path) => path.toLowerCase().split('/').at(-1) === '.env.example';

/**
 * Findings in the staged content. `read(path)` returns the staged bytes (a Buffer); a throw or a
 * missing result refuses that path. `isNew(path)` says whether the path is new in this commit.
 */
export function stagedFindings(paths, read, isNew = () => false) {
  const out = [];
  for (const path of paths) {
    if (!isScanned(path)) continue;
    let buf;
    try {
      buf = read(path);
    } catch {
      buf = null;
    }
    if (!Buffer.isBuffer(buf)) {
      out.push(`${path}: could not be read from the index`);
      continue;
    }
    const text = textOf(buf);
    if (text === null) {
      if (isNew(path) && !isAllowedBinary(path)) out.push(`${path}: new binary file (not in the allowlist of scripts/guard-staged.mjs)`);
      continue;
    }
    for (const { kind, line, length } of realData(text)) out.push(`${path}:${line}: ${kind} (${length} digits/chars)`);
    for (const { kind, line, length } of secretData(text)) out.push(`${path}:${line}: ${kind} (${length} chars)`);
    if (isEnvExample(path)) for (const { kind, line } of envExampleFindings(text)) out.push(`${path}:${line}: ${kind} (keep it empty)`);
  }
  return out;
}

/** The staged blob of a path (":path" in the index). Throws when git cannot give it. */
function stagedBlob(path) {
  return execFileSync('git', ['show', `:${path}`], { maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
}

/** Parses `git diff --cached --name-status -z`: [{status, path}], with the new path of a rename or copy. */
export function parseNameStatus(raw) {
  const parts = raw.split('\0');
  const out = [];
  for (let i = 0; i < parts.length && parts[i]; ) {
    const status = parts[i][0];
    if (status === 'R' || status === 'C') {
      out.push({ status, path: parts[i + 2] });
      i += 3;
    } else {
      out.push({ status, path: parts[i + 1] });
      i += 2;
    }
  }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const entries = parseNameStatus(execFileSync('git', ['diff', '--cached', '--name-status', '-z', '--diff-filter=ACMRT'], { encoding: 'utf8' }));
  const staged = entries.map((e) => e.path);
  const fresh = new Set(entries.filter((e) => 'ACR'.includes(e.status)).map((e) => e.path));
  const refused = refusedPaths(staged);
  if (refused.length) {
    console.error('guard-staged: refusing to commit:');
    for (const { path, why } of refused) console.error(`  ${path}  (${why})`);
    console.error('Unstage them (git restore --staged <path>).');
    process.exit(1);
  }
  const findings = stagedFindings(staged, stagedBlob, (path) => fresh.has(path));
  if (findings.length) {
    console.error('guard-staged: refusing to commit; the staged content holds what looks like real WhatsApp ids, phone numbers or secrets, or could not be checked:');
    for (const f of findings) console.error(`  ${f}`);
    console.error('Use the fake shapes of tests/fixtures (000000000xxx@c.us, +00 000 000 0xxx); build fake secrets at run time.');
    console.error('A new binary file needs a decision: add its path to BINARY_ALLOWED in scripts/guard-staged.mjs if it belongs.');
    process.exit(1);
  }
}
