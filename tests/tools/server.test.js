// A start-and-stop smoke test of tools/server.ts as a process: it refuses to start without its audit key (fail
// closed); with full configuration it listens, answers /healthz "unavailable" (no Mongo), and stops cleanly (IPC
// 'shutdown' everywhere, SIGTERM where available). Fake secrets only, in a temporary .env.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../../tools/server.ts', import.meta.url));
const FAKE_PASSWORD = `fake-password-${'p'.repeat(8)}`;
const FAKE_KEY = `fake-audit-key-${'k'.repeat(24)}`;

/** A port nothing listens on right now. */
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

describe('tools/server.ts, as a process', () => {
  let dir;
  let base;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ottis-tools-smoke-'));
    const mongoPort = await freePort();
    base = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      OTTIS_TOOLS_MONGO_URL: `mongodb://127.0.0.1:${mongoPort}/?directConnection=true`,
      OTTIS_TOOLS_DB: 'ottis_test',
    };
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  const dotenv = (name, lines) => {
    const file = join(dir, name);
    writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
  };

  test('refuses to start without the audit key, naming the secret but not printing any value', async () => {
    const port = await freePort();
    const { exited, out } = start({ ...base, OTTIS_TOOLS_PORT: String(port), OTTIS_TOOLS_DOTENV: dotenv('no-key.env', [`OTTIS_MONGO_TOOLS_PASSWORD=${FAKE_PASSWORD}`]) });
    assert.deepEqual(await exited, { code: 1, signal: null });
    assert.match(out.text, /refusing to start: the audit key \(secret tools_audit_key\)/);
    assert.ok(!out.text.includes(FAKE_PASSWORD));
  });

  test("starts, answers /healthz with 'unavailable' while nothing is reachable, and stops on 'shutdown'", { timeout: 30_000 }, async () => {
    const port = await freePort();
    const env = { ...base, OTTIS_TOOLS_PORT: String(port), OTTIS_TOOLS_DOTENV: dotenv('full.env', [`OTTIS_MONGO_TOOLS_PASSWORD=${FAKE_PASSWORD}`, `OTTIS_TOOLS_AUDIT_KEY=${FAKE_KEY}`]) };
    const { child, out, exited } = start(env);
    try {
      assert.ok(await until(() => out.text.includes('ottis-tools: listening'), 20_000), out.text);
      assert.match(out.text, /policy unavailable/);
      assert.deepEqual(await health(port), { status: 503, body: 'unavailable' });
      child.send('shutdown');
      assert.deepEqual(await exited, { code: 0, signal: null });
      assert.match(out.text, /shutdown, stopping[\s\S]*stopped/);
      assert.ok(!out.text.includes(FAKE_PASSWORD) && !out.text.includes(FAKE_KEY), 'no secret in the output');
    } finally {
      child.kill();
    }
  });

  test('stops on SIGTERM', { skip: process.platform === 'win32' && 'Windows has no SIGTERM to send (the IPC message above covers it)', timeout: 30_000 }, async () => {
    const port = await freePort();
    const env = { ...base, OTTIS_TOOLS_PORT: String(port), OTTIS_TOOLS_DOTENV: dotenv('sigterm.env', [`OTTIS_MONGO_TOOLS_PASSWORD=${FAKE_PASSWORD}`, `OTTIS_TOOLS_AUDIT_KEY=${FAKE_KEY}`]) };
    const { child, out, exited } = start(env);
    try {
      assert.ok(await until(() => out.text.includes('ottis-tools: listening'), 20_000), out.text);
      child.kill('SIGTERM');
      assert.deepEqual(await exited, { code: 0, signal: null });
      assert.match(out.text, /SIGTERM, stopping/);
    } finally {
      child.kill();
    }
  });

  test('a stop during the first policy load is honoured', { timeout: 30_000 }, async () => {
    const port = await freePort();
    const env = { ...base, OTTIS_TOOLS_PORT: String(port), OTTIS_TOOLS_DOTENV: dotenv('early.env', [`OTTIS_MONGO_TOOLS_PASSWORD=${FAKE_PASSWORD}`, `OTTIS_TOOLS_AUDIT_KEY=${FAKE_KEY}`]) };
    const { child, out, exited } = start(env);
    try {
      // The first load waits about 3 s for Mongo; ask to stop before it is done.
      child.once('spawn', () => setTimeout(() => child.connected && child.send('shutdown'), 300));
      assert.deepEqual(await exited, { code: 0, signal: null });
      assert.ok(!out.text.includes('ottis-tools: listening'), out.text);
    } finally {
      child.kill();
    }
  });
});
