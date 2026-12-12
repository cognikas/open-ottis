// Panel: fail closed (A10). A database that does not answer, a policy the engine would refuse, or
// any error while checking access ends in "unavailable" or a refusal, never in stale or partial data.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DbUnavailable, createClient, pingOrUnavailable } from '../../panel/lib/server/db.ts';
import { PolicyUnavailable, loadSnapshot } from '../../panel/lib/server/policy.ts';
import { envExampleFindings, isAllowedBinary, parseNameStatus, refusedPaths, secretData, stagedFindings } from '../../scripts/guard-staged.mjs';
import { T, prefixLog2 } from '../../scripts/lib/secrets.mjs';
import { readFileSync } from 'node:fs';

function fakeDb({ failFind } = {}) {
  const written = [];
  const coll = (name) => ({
    find: () => ({
      sort: () => ({
        toArray: async () => {
          if (failFind) throw Object.assign(new Error('gone'), { name: 'MongoNetworkError' });
          return [];
        },
      }),
    }),
    insertOne: async (doc) => written.push({ coll: name, doc }),
    countDocuments: async () => 0,
  });
  return { written, collection: coll };
}

describe('fail closed', () => {
  test('a database that does not answer is DbUnavailable, without the driver error', async () => {
    const client = createClient({ mongo: { url: 'mongodb://127.0.0.1:9/?directConnection=true', username: 'ottis_panel', password: 'x'.repeat(32), dbName: 'ottis_test' } }, { serverSelectionTimeoutMS: 300 });
    try {
      await assert.rejects(pingOrUnavailable(client.db('ottis_test')), (e) => e instanceof DbUnavailable && e.message === 'database unavailable');
    } finally {
      await client.close();
    }
  });

  test('a policy the engine would refuse is unavailable, and the failure is audited and alerted', async () => {
    const db = fakeDb();
    // Empty collections: the locked rules are missing, so loadPolicy refuses the policy.
    await assert.rejects(loadSnapshot(db), PolicyUnavailable);
    assert.ok(db.written.some((w) => w.coll === 'ottismanager_audit' && w.doc.type === 'policy.load.failed'));
    assert.ok(db.written.some((w) => w.coll === 'ottismanager_alerts' && w.doc.type === 'policy.load-failed'));
    assert.ok(!JSON.stringify(db.written).includes('rule:'), 'no ids or messages from the failure');
  });

  test('a driver error while loading is passed on (the page shows unavailable), not swallowed', async () => {
    await assert.rejects(loadSnapshot(fakeDb({ failFind: true })), (e) => e.name === 'MongoNetworkError');
  });
});

describe('pre-commit guard', () => {
  test('refuses .env files (except .env.example), *.local.* and data/', () => {
    const refused = refusedPaths(['.env', 'panel/.env.production', '.env.example', 'seed/manual.local.json', 'data/x.json', 'panel/data/y', 'docs/data.md', 'panel/lib/server/db.ts']).map((r) => r.path);
    assert.deepEqual(refused.sort(), ['.env', 'data/x.json', 'panel/.env.production', 'panel/data/y', 'seed/manual.local.json']);
  });
  test('scans the staged bytes it is given, skipping changed binary, generated and node_modules files; an unreadable one is refused', () => {
    const d = (n, digit = '5') => digit.repeat(n);
    const blobs = {
      'a.js': Buffer.from(`const ok = '+00 000 000 0001';
const bad = '${d(12)}@c.us';
`),
      'b.bin': Buffer.concat([Buffer.from([0]), Buffer.from(`${d(12)}@c.us`)]),
      'pnpm-lock.yaml': Buffer.from(d(12)),
      'node_modules/x/y.js': Buffer.from(d(12)),
      'gone.js': null,
    };
    const read = (p) => blobs[p];
    const found = stagedFindings(Object.keys(blobs), read);
    assert.deepEqual(found, ['a.js:2: whatsapp id (17 digits/chars)', 'gone.js: could not be read from the index']);
    assert.ok(!found.join('').includes(d(12)), 'never the value');
  });
});

describe('pre-commit guard: names and secrets', () => {
  test('names are compared case-insensitively; keys and certificates are refused', () => {
    const refused = refusedPaths(['.ENV', 'Panel/.Env.Local', 'Data/x.json', 'seed/Manual.LOCAL.json', 'certs/server.KEY', 'a/b.pem', 'c.p12', 'd.PFX', '.env.example', 'docs/keys.md', 'panel/lib/server/key.ts']).map((r) => r.path);
    assert.deepEqual(refused.sort(), ['.ENV', 'Data/x.json', 'Panel/.Env.Local', 'a/b.pem', 'c.p12', 'certs/server.KEY', 'd.PFX', 'seed/Manual.LOCAL.json'].sort());
  });

  // Fake secrets are built at run time from seeded bytes (sha256 in counter mode): the same
  // samples on every run, so these tests cannot flake, and this file never trips the guard itself.
  function seeded(seed) {
    let block = Buffer.alloc(0);
    let at = 0;
    let counter = 0;
    return (n) => {
      const out = Buffer.alloc(n);
      for (let k = 0; k < n; k += 1) {
        if (at >= block.length) {
          block = createHash('sha256').update(`${seed}:${counter}`).digest();
          counter += 1;
          at = 0;
        }
        out[k] = block[at];
        at += 1;
      }
      return out;
    };
  }
  const bytes = seeded('guard-fixtures');
  const b64 = (n) => bytes(n).toString('base64');
  const hexOf = (n) => bytes(n).toString('hex');
  const letters = (n) => {
    let out = '';
    while (out.length < n) out += b64(96).replace(/[^A-Za-z]/g, '');
    return out.slice(0, n);
  };

  test('ottis tokens, hex and base64 secrets are found, by line and kind only', () => {
    const token = `ottis_${letters(64)}`;
    const secret = b64(48);
    const hex = hexOf(32);
    const text = ['const a = 1;', `token: ${token}`, `SECRET=${secret}`, `key = '${hex}'`].join('\n');
    const found = secretData(text);
    assert.deepEqual(found.map((f) => [f.kind, f.line]), [['ottis token', 2], ['base64 secret', 3], ['hex secret', 4]]);
    const lines = stagedFindings(['x.txt'], () => Buffer.from(text));
    assert.equal(lines.length, 3);
    for (const v of [token, secret, hex]) assert.ok(!lines.join('').includes(v), 'never the value');
  });

  // The aim: a random secret of 16 bytes or more, in base64, base64url or hex, is caught every
  // time (scripts/lib/secrets.mjs: at most 2^-20 get through, by construction). 20,000 per length,
  // across the encodings, on its own and glued to other text.
  const ENCODINGS = [(b) => b.toString('base64'), (b) => b.toString('base64url'), (b) => b.toString('hex'), (b) => b.toString('hex').toUpperCase()];
  const CONTEXTS = [
    (s) => `SECRET=${s}`,
    (s) => `key: '${s}'`,
    (s) => `"token": "${s}",`,
    (s) => s,
    (s) => `api_key_${s}`,
    (s) => `https://hooks.example.test/services/T00000000/B00000000/${s}`,
    (s) => `AIza${s}`,
    (s) => `export const productionApiKey = '${s}-prod';`,
  ];
  for (const size of [16, 24, 32, 48, 64]) {
    test(`every random secret of ${size} bytes is caught: 20,000 seeded samples, base64, base64url and hex, alone and glued`, () => {
      const next = seeded(`guard-secrets:${size}`);
      const missed = [];
      for (let i = 0; i < 20_000; i += 1) {
        const secret = ENCODINGS[i % ENCODINGS.length](next(size));
        if (secretData(CONTEXTS[Math.floor(i / ENCODINGS.length) % CONTEXTS.length](secret)).length === 0) missed.push(i);
      }
      assert.deepEqual(missed, []);
    });
  }

  test('names, paths, ids, UUIDs and digests with their exact length are let through', () => {
    const text = [
      `image: node:24-alpine@sha256:${hexOf(32)}`,
      `integrity: sha512-${b64(64)}`,
      `"packageManager": "pnpm@12.26.0+sha512.${hexOf(64)}"`,
      `a sha1: sha1:${hexOf(20)}`,
      'import { createAuth } from "../../panel/lib/server/auth.ts";',
      'const veryLongIdentifierNameWithoutAnyRandomnessInIt = true;',
      'withdrawTokenProposals enableSessionForAPIKeys dangerouslySetInnerHTML noFallthroughCasesInSwitch',
      'WEBHOOK_DISPATCH_MAX_QUEUED OTTIS_MONGO_POLICY_PASSWORD __NEXT_PRIVATE_STANDALONE_CONFIG',
      "'X-DNS-Prefetch-Control': 'off', 'Cross-Origin-Resource-Policy': 'same-origin', 'X-Permitted-Cross-Domain-Policies': 'none'",
      'RUN rm -f /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn',
      'grant:20261205-fake-route chat:fake-family rule:wake.trivial grant:20261204-fake-team-monitor-a1b2c3',
      "id: 'false_panel_0000000000000000PANELMSG1', ref: '/api/v1/policy/rules/x/y'",
      'abcdefghijklmnopqrstuvwxyz0123456789 ABCDEFGHIJKLMNOPQRSTUVWXYZ234567 fake-secret-value-0123456789abcdef',
      `${'-'.repeat(80)} ${'0'.repeat(40)}1 ${'='.repeat(40)}`,
      'request 3f2b8c1e-9a4d-4e6f-b7a0-c5d9e1f2a3b4, ObjectId("64b7f0c2e1a9d3b4c5f6a7b8")',
      Array.from({ length: 40 }, (_, i) => i % 10).join(''), // digits only: not hex, not base64
    ].join('\n');
    assert.deepEqual(secretData(text), []);
    assert.deepEqual(stagedFindings(['pnpm-lock.yaml'], () => Buffer.from(`k: ${b64(64)}`)), []);
  });

  test("a digest prefix lets through only that digest's exact length", () => {
    assert.deepEqual(secretData(`sha256:${hexOf(22)}`).map((f) => f.kind), ['hex secret'], 'not a sha256 length');
    assert.deepEqual(secretData(`integrity: sha512-${b64(48)}`).map((f) => f.kind), ['base64 secret'], 'not a sha512 length');
    assert.deepEqual(secretData(`password: ${hexOf(32)}`).map((f) => f.kind), ['hex secret'], 'no prefix');
  });

  test('a GitHub Actions pin: only a full commit SHA right after "uses: owner/repo@" at the start of its line', () => {
    const sha = hexOf(20);
    const pins = [
      `      - uses: actions/checkout@${sha} # v7.0.1`,
      `    uses: actions/setup-node@${sha}`,
      `  - uses: 'owner/repo/sub/path@${sha}'`,
      `uses: "owner/repo@${sha}"`,
    ];
    assert.deepEqual(secretData(pins.join('\n')), []);
    const caught = [
      `      - uses: actions/checkout@${sha}0`, // 41 characters
      `      - uses: actions/checkout@${sha.toUpperCase()}`, // a SHA is lowercase
      `      - uses: actions/checkout@${sha.slice(0, 32)}`, // not a full SHA
      `      run: echo uses: actions/checkout@${sha}`, // not where the line opens
      `password: owner/repo@${sha}`, // no "uses:"
      `      - uses: ${sha}`, // no owner/repo@
      `token=x uses: owner/repo@${sha}`,
    ];
    for (const line of caught) assert.deepEqual(secretData(line).map((f) => f.kind), ['hex secret'], line);
    // CRLF text, a second hex run on a pin's line, and a caught line right after a pin's line.
    assert.deepEqual(secretData(`${pins.join('\r\n')}\r\n`), [], 'CRLF');
    const other = hexOf(20).split('').reverse().join('');
    assert.deepEqual(secretData(`      - uses: actions/checkout@${sha} # ${other}`).map((f) => f.kind), ['hex secret'], 'second run');
    assert.deepEqual(secretData([pins[0], `token: ${other}`].join('\n')).map((f) => [f.kind, f.line]), [['hex secret', 2]], 'next line');
    assert.deepEqual(secretData([pins[0], `token: ${other}`].join('\r\n')).map((f) => [f.kind, f.line]), [['hex secret', 2]], 'next line, CRLF');
  });

  test('the word model is a probability distribution (what the bound rests on), and the bar is 20 bits', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_/+';
    assert.equal(T, 20);
    for (const n of [1, 2, 3]) {
      let sum = 0;
      const walk = (prefix) => {
        if (prefix.length === n) sum += 2 ** prefixLog2(prefix)[n];
        else for (const ch of alphabet) walk(prefix + ch);
      };
      walk('');
      assert.ok(sum <= 1 + 1e-9 && sum > 0.9, `strings of ${n}: ${sum}`);
    }
  });

  test('the auth secret shape (64 bytes in base64) is caught, whatever follows the "="', () => {
    assert.deepEqual(secretData(`OTTIS_PANEL_AUTH_SECRET=${b64(64)}`).map((f) => f.kind), ['auth-secret-shaped base64']);
    assert.deepEqual(secretData(`secret: '${b64(64)}'`).map((f) => f.kind), ['auth-secret-shaped base64']);
  });

  test('.env.example: a *_PASSWORD or *_SECRET key with a value is refused, empty ones pass', () => {
    const text = ['OTTIS_MONGO_ROOT_PASSWORD=', 'OTTIS_PANEL_AUTH_SECRET=   # 64 random bytes, base64', `OTTIS_X_PASSWORD=${'p'.repeat(12)}`, `# OTTIS_Y_SECRET="${'s'.repeat(8)}"`, 'OTTIS_PANEL_PORT=4784'].join('\n');
    assert.deepEqual(envExampleFindings(text).map((f) => [f.kind, f.line]), [['value for OTTIS_X_PASSWORD', 3], ['value for OTTIS_Y_SECRET', 4]]);
    const lines = stagedFindings(['.env.example'], () => Buffer.from(text));
    assert.equal(lines.length, 2);
    assert.ok(!lines.join('').includes('p'.repeat(12)), 'never the value');
    assert.deepEqual(stagedFindings(['docs/x.md'], () => Buffer.from(text)), [], 'only .env.example files');
    // The repo's own .env.example passes.
    assert.deepEqual(envExampleFindings(readFileSync(new URL('../../.env.example', import.meta.url), 'utf8')), []);
  });

  test('a staged path that cannot be read refuses the commit', () => {
    const tooBig = () => {
      throw Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' });
    };
    assert.deepEqual(stagedFindings(['big.txt'], tooBig), ['big.txt: could not be read from the index']);
    assert.deepEqual(stagedFindings(['gone.txt'], () => null), ['gone.txt: could not be read from the index']);
    assert.deepEqual(stagedFindings(['pnpm-lock.yaml'], tooBig), [], 'the lockfile is not read at all');
  });

  test('new binary files are refused outside the allowlist; changed ones are not', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const isNew = () => true;
    assert.deepEqual(stagedFindings(['tools/blob.bin'], () => png, isNew), ['tools/blob.bin: new binary file (not in the allowlist of scripts/guard-staged.mjs)']);
    assert.deepEqual(stagedFindings(['panel/app/icon.png', 'panel/public/img/logo.webp'], () => png, isNew), []);
    assert.deepEqual(stagedFindings(['tools/blob.bin'], () => png, () => false), [], 'an existing binary changed');
    assert.equal(isAllowedBinary('panel/app/../../x.png'), false);
    assert.equal(isAllowedBinary('panel/lib/server/x.png'), false);
  });

  test('UTF-16 text with a byte-order mark is decoded and scanned', () => {
    const text = `x\ntoken: ottis_${letters(64)}\n`;
    const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    const be = Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]);
    for (const buf of [le, be]) assert.deepEqual(stagedFindings(['notes.txt'], () => buf, () => true), ['notes.txt:2: ottis token (70 chars)']);
  });

  test('git name-status: renames and copies give the new path', () => {
    const raw = ['M', 'a.txt', 'R100', 'old.txt', 'new.txt', 'A', 'b.png', 'C075', 'src.txt', 'copy.txt', ''].join('\0');
    assert.deepEqual(parseNameStatus(raw), [
      { status: 'M', path: 'a.txt' },
      { status: 'R', path: 'new.txt' },
      { status: 'A', path: 'b.png' },
      { status: 'C', path: 'copy.txt' },
    ]);
  });
});
