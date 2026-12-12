// Panel: /ws/alerts handshake and life cycle (docs/phase-1-g.md, section 6), with fake deps on an
// ephemeral local server: no token, bad token, wrong scope, bad Origin, token in the URL, caps,
// message size, revoke closes the socket, re-validation, session mode, payload shape.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createAlertsHub, CLOSE, WS_PATH } from '../../panel/lib/server/ws-alerts.ts';

const { WebSocket } = createRequire(new URL('../../panel/package.json', import.meta.url))('ws');

const GOOD = `ottis_${'G'.repeat(64)}`;
const NO_SCOPE = `ottis_${'S'.repeat(64)}`;
const LIMITED = `ottis_${'L'.repeat(64)}`;

function setup(over = {}) {
  const state = { revoked: new Set(), handlers: null, alerts: [], events: [], session: null };
  let port = 0;
  const deps = {
    hosts: [],
    origins: [],
    sessionFor: async () => state.session,
    checkToken: async (raw) => {
      if (raw === NO_SCOPE) return { ok: false, reason: 'scope' };
      if (raw === LIMITED) return { ok: false, reason: 'rate-limited' };
      if (raw !== GOOD || state.revoked.has('tok1')) return { ok: false, reason: 'unknown' };
      return { ok: true, token: { id: 'tok1', userId: 'u1', kind: 'personal', scopes: ['alerts:subscribe'], role: 'admin' } };
    },
    alertsSince: async (since) => state.alerts.filter((a) => new Date(a.at) > since),
    onEvent: (e) => state.events.push(e),
    subscribe: (h) => {
      state.handlers = h;
      return () => undefined;
    },
    limits: { authTimeoutMs: 300, heartbeatMs: 60_000, idleMs: 60_000, revalidateMs: 60_000, pollMs: 50, ...over.limits },
  };
  const server = createServer((_req, res) => res.end());
  let hub;
  server.on('upgrade', (req, socket, head) => void hub.handleUpgrade(req, socket, head));
  return {
    state,
    async start() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      port = server.address().port;
      deps.hosts = [`127.0.0.1:${port}`];
      deps.origins = [`http://127.0.0.1:${port}`];
      hub = createAlertsHub(deps);
    },
    get hub() {
      return hub;
    },
    url: (path = WS_PATH) => `ws://127.0.0.1:${port}${path}`,
    origin: () => `http://127.0.0.1:${port}`,
    async stop() {
      await hub.close();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Opens a socket and collects what happens: HTTP refusal, messages, close code. */
function connect(env, { path, origin, send, headers } = {}) {
  const s = new WebSocket(env.url(path), { origin: origin === undefined ? env.origin() : origin || undefined, headers });
  const r = { status: null, messages: [], code: null, socket: s };
  r.done = new Promise((resolve) => {
    s.on('unexpected-response', (_req, res) => {
      r.status = res.statusCode;
      resolve(r);
    });
    s.on('message', (d) => r.messages.push(JSON.parse(d.toString())));
    s.on('close', (code) => {
      r.code = code;
      resolve(r);
    });
    s.on('error', () => undefined);
  });
  r.opened = new Promise((resolve) => s.on('open', () => {
    for (const m of [].concat(send ?? [])) s.send(m);
    resolve();
  }));
  r.next = () => new Promise((resolve) => s.once('message', (d) => resolve(JSON.parse(d.toString()))));
  return r;
}

describe('/ws/alerts', () => {
  const env = setup();
  before(() => env.start());
  after(() => env.stop());

  test('a present Origin must be allowed (CSWSH), for token and cookie clients alike', async () => {
    assert.equal((await connect(env, { origin: 'http://evil.example' }).done).status, 403);
    assert.equal((await connect(env, { origin: 'null' }).done).status, 403);
    assert.equal((await connect(env, { origin: 'http://evil.example', send: JSON.stringify({ type: 'auth', token: GOOD }) }).done).status, 403);
  });

  test('without an Origin a token client may connect (an agent), but the cookie is not used', async () => {
    const c = connect(env, { origin: '', send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.deepEqual(await c.next(), { type: 'ready', via: 'token' });
    c.socket.close();
    await c.done;
    env.state.session = { sessionId: 's9', userId: 'u9', stillValid: async () => true };
    try {
      // A valid session but no Origin: never "ready via session"; without a token it times out.
      const r = await connect(env, { origin: '' }).done;
      assert.equal(r.code, CLOSE.timeout);
      assert.ok(!r.messages.some((m) => m.via === 'session'));
    } finally {
      env.state.session = null;
    }
  });

  test('a token in the URL, or another path, is refused', async () => {
    assert.equal((await connect(env, { path: `${WS_PATH}?token=${GOOD}` }).done).status, 400);
    assert.equal((await connect(env, { path: '/ws/other' }).done).status, 404);
  });

  test('no token in time: closed with 4408', async () => {
    assert.equal((await connect(env).done).code, CLOSE.timeout);
  });

  test('a bad first message, an unknown token, a token without the scope, a rate-limited token', async () => {
    assert.equal((await connect(env, { send: 'not json' }).done).code, CLOSE.badMessage);
    assert.equal((await connect(env, { send: JSON.stringify({ type: 'ping' }) }).done).code, CLOSE.badMessage);
    assert.equal((await connect(env, { send: JSON.stringify({ type: 'auth', token: `ottis_${'U'.repeat(64)}` }) }).done).code, CLOSE.unauthorized);
    assert.equal((await connect(env, { send: JSON.stringify({ type: 'auth', token: NO_SCOPE }) }).done).code, CLOSE.forbidden);
    assert.equal((await connect(env, { send: JSON.stringify({ type: 'auth', token: LIMITED }) }).done).code, CLOSE.tooMany);
  });

  test('messages over 1 KiB are refused', async () => {
    assert.equal((await connect(env, { send: JSON.stringify({ type: 'auth', token: 'x'.repeat(2000) }) }).done).code, 1009);
  });

  test('a valid token gets ready, pong and alerts with ids only', async () => {
    const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.deepEqual(await c.next(), { type: 'ready', via: 'token' });
    c.socket.send(JSON.stringify({ type: 'ping' }));
    assert.deepEqual(await c.next(), { type: 'pong' });
    const alert = { id: 'a1', type: 'token.created', severity: 'info', at: new Date(Date.now() + 1000).toISOString(), ids: { tokenId: 't9' } };
    env.state.alerts.push(alert);
    const msg = await c.next();
    assert.deepEqual(msg, { type: 'alert', alert });
    assert.deepEqual(Object.keys(msg.alert).sort(), ['at', 'id', 'ids', 'severity', 'type']);
    c.socket.send(JSON.stringify({ type: 'auth', token: GOOD }));
    assert.equal((await c.done).code, CLOSE.badMessage);
  });

  test('at most 3 connections per token', async () => {
    const open = [];
    for (let i = 0; i < 3; i++) {
      const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
      assert.equal((await c.next()).type, 'ready');
      open.push(c);
    }
    const fourth = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.equal((await fourth.done).code, CLOSE.tooMany);
    for (const c of open) c.socket.close();
    await Promise.all(open.map((c) => c.done));
  });

  test('revoking the token closes its sockets at once', async () => {
    const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.equal((await c.next()).type, 'ready');
    env.state.revoked.add('tok1');
    env.state.handlers.tokenRevoked('tok1');
    assert.equal((await c.done).code, CLOSE.unauthorized);
    env.state.revoked.clear();
  });

  test('the kill switch re-checks every token socket', async () => {
    const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.equal((await c.next()).type, 'ready');
    env.state.revoked.add('tok1');
    env.state.handlers.killSwitch();
    assert.equal((await c.done).code, CLOSE.unauthorized);
    env.state.revoked.clear();
  });

  test('a signed-in browser (session cookie) is ready without a token, and loses the socket when the session ends', async () => {
    let valid = true;
    env.state.session = { sessionId: 's1', userId: 'u2', stillValid: async () => valid };
    const c = connect(env);
    assert.deepEqual(await c.next(), { type: 'ready', via: 'session' });
    valid = false;
    env.state.handlers.userChanged('u2');
    assert.equal((await c.done).code, CLOSE.unauthorized);
    env.state.session = null;
  });

  test('refusals are reported without the token', () => {
    assert.ok(env.state.events.some((e) => e.kind === 'refused'));
    assert.ok(!JSON.stringify(env.state.events).includes('ottis_'));
  });
});

describe('/ws/alerts timers', () => {
  const env = setup({ limits: { revalidateMs: 100 } });
  before(() => env.start());
  after(() => env.stop());

  test('re-validation closes a socket whose token stopped working', async () => {
    const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.equal((await c.next()).type, 'ready');
    env.state.revoked.add('tok1');
    assert.equal((await c.done).code, CLOSE.unauthorized);
  });
});

describe('/ws/alerts idle', () => {
  const env = setup({ limits: { heartbeatMs: 100, idleMs: 150 } });
  before(() => env.start());
  after(() => env.stop());

  test('a silent client is closed (idle timeout)', async () => {
    const c = connect(env, { send: JSON.stringify({ type: 'auth', token: GOOD }) });
    assert.equal((await c.next()).type, 'ready');
    assert.equal((await c.done).code, CLOSE.timeout);
  });
});
