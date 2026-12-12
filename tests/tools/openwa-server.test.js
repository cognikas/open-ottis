// tools/server.ts with each OpenWA mode, as a process: shadow, live on ottis_test and unapproved live refuse to
// start (fail closed); fake mode sends the fake only its own key. Offline: servers on 127.0.0.1 only.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFakeOpenWaServer } from '../../tools/openwa/fake-server.ts';

const SERVER = fileURLToPath(new URL('../../tools/server.ts', import.meta.url));
const FAKE_PASSWORD = `fake-password-${'p'.repeat(8)}`;
const FAKE_AUDIT_KEY = `fake-audit-key-${'k'.repeat(24)}`;
const FAKE_OPENWA_KEY = `fake-real-openwa-key-${'r'.repeat(12)}`;

async function freePort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

function start(env) {
  const child = fork(SERVER, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const out = { text: '' };
  child.stdout.on('data', (c) => (out.text += c));
  child.stderr.on('data', (c) => (out.text += c));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  return { child, out, exited };
}

async function until(fn, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

const health = (port) =>
  new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path: '/healthz', headers: { host: `ottis-tools.localhost:${port}` }, agent: false }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });

describe('tools/server.ts and the OpenWA mode', () => {
  let dir;
  let base;
  let dotenv;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ottis-tools-openwa-'));
    dotenv = join(dir, 'full.env');
    writeFileSync(dotenv, [`OTTIS_MONGO_TOOLS_PASSWORD=${FAKE_PASSWORD}`, `OTTIS_TOOLS_AUDIT_KEY=${FAKE_AUDIT_KEY}`, `OTTIS_OPENWA_API_KEY=${FAKE_OPENWA_KEY}`, ''].join('\n'));
    base = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      OTTIS_TOOLS_MONGO_URL: `mongodb://127.0.0.1:${await freePort()}/?directConnection=true`,
      OTTIS_TOOLS_DB: 'ottis_test',
      OTTIS_TOOLS_DOTENV: dotenv,
    };
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('shadow (phase 3) and an unknown mode refuse to start', { timeout: 30_000 }, async () => {
    for (const [mode, message] of [
      ['shadow', /refusing to start: OTTIS_OPENWA_MODE=shadow comes with phase 3/],
      ['real', /refusing to start: OTTIS_OPENWA_MODE must be fake, shadow or live/],
    ]) {
      const { exited, out } = start({ ...base, OTTIS_TOOLS_PORT: String(await freePort()), OTTIS_OPENWA_MODE: mode });
      assert.deepEqual(await exited, { code: 1, signal: null }, out.text);
      assert.match(out.text, message);
    }
  });

  test('live refuses on ottis_test, without a URL, and without the go in ottistools_state (unreadable here); OpenWA is never called', { timeout: 30_000 }, async () => {
    const openwa = await startFakeOpenWaServer();
    const live = { ...base, OTTIS_TOOLS_DB: 'ottis', OTTIS_OPENWA_MODE: 'live' };
    try {
      const onTest = start({ ...live, OTTIS_TOOLS_DB: 'ottis_test', OTTIS_TOOLS_PORT: String(await freePort()), OTTIS_OPENWA_URL: openwa.url });
      assert.deepEqual(await onTest.exited, { code: 1, signal: null }, onTest.out.text);
      assert.match(onTest.out.text, /refusing to start: OTTIS_OPENWA_MODE=live runs only on the ottis database, never ottis_test/);

      const noUrl = start({ ...live, OTTIS_TOOLS_PORT: String(await freePort()) });
      assert.deepEqual(await noUrl.exited, { code: 1, signal: null });
      assert.match(noUrl.out.text, /OTTIS_OPENWA_URL must be set in live mode/);

      const { exited, out } = start({ ...live, OTTIS_TOOLS_PORT: String(await freePort()), OTTIS_OPENWA_URL: openwa.url });
      assert.deepEqual(await exited, { code: 1, signal: null }, out.text);
      assert.match(out.text, /refusing to start: OTTIS_OPENWA_MODE=live needs ottistools_state\.liveSendsApprovedAt/);
      assert.ok(!out.text.includes('listening'));
      assert.ok(!out.text.includes(FAKE_OPENWA_KEY) && !out.text.includes(FAKE_PASSWORD), 'no secret in the output');
      assert.deepEqual(openwa.requests, []);
    } finally {
      await openwa.close();
    }
  });

  test("fake mode over HTTP: /healthz asks the fake, with the fake's key, never the real one", { timeout: 30_000 }, async () => {
    const fake = await startFakeOpenWaServer();
    const port = await freePort();
    const { child, out, exited } = start({ ...base, OTTIS_TOOLS_PORT: String(port), OTTIS_OPENWA_FAKE_URL: fake.url, OTTIS_OPENWA_URL: 'http://openwa:2785' });
    try {
      assert.ok(await until(() => out.text.includes('ottis-tools: listening'), 20_000), out.text);
      assert.match(out.text, /OpenWA fake \(over HTTP\)/);
      // Mongo is down, so still unavailable; the fake was asked all the same.
      assert.deepEqual(await health(port), { status: 503, body: 'unavailable' });
      assert.deepEqual(
        fake.requests.map((r) => [r.method, r.path, r.withKey, r.keyOk]),
        [
          ['GET', '/api/health', false, false],
          ['GET', '/api/sessions/ottis', true, true],
        ],
      );
      child.send('shutdown');
      assert.deepEqual(await exited, { code: 0, signal: null });
    } finally {
      child.kill();
      await fake.close();
    }
  });
});
