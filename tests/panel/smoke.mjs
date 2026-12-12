// Smoke test against a running panel (docs/phase-1-g.md §9). Read-only: signs nobody in and writes nothing.
//   node tests/panel/smoke.mjs [port]     default: OTTIS_PANEL_PORT, else 4784
// One line per check, no secrets; exits 1 on failure. Connects to 127.0.0.1 with the panel's Host header (Node on Windows does not resolve *.localhost).
import { request } from 'node:http';
import { createRequire } from 'node:module';

const port = Number(process.argv[2] ?? process.env.OTTIS_PANEL_PORT ?? 4784);
const HOST = `ottis-panel.localhost:${port}`;
const origin = `http://${HOST}`;
const require = createRequire(new URL('../../panel/package.json', import.meta.url));
const { WebSocket } = require('ws');

let failed = 0;
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`);
  if (!ok) failed += 1;
};

/** One request to 127.0.0.1:<port>, with the panel's Host unless another is given. */
function get(path, headers = {}, method = 'GET', body = undefined) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host: HOST, ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (d) => {
        text += d;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const header = (r, name) => {
  const v = r.headers[name.toLowerCase()];
  return Array.isArray(v) ? v.join(', ') : (v ?? '');
};

function ws(path, opts = {}) {
  return new Promise((resolve) => {
    const s = new WebSocket(`ws://127.0.0.1:${port}${path}`, { ...opts, headers: { host: HOST, ...opts.headers } });
    let opened = false;
    const done = (r) => {
      clearTimeout(t);
      resolve(r);
    };
    const t = setTimeout(() => {
      s.terminate();
      done({ kind: 'timeout' });
    }, 10_000);
    s.on('unexpected-response', (_req, res) => done({ kind: 'http', status: res.statusCode }));
    s.on('open', () => {
      opened = true;
      if (opts.send) s.send(opts.send);
    });
    s.on('close', (code) => done({ kind: 'closed', code, opened }));
    s.on('error', () => undefined);
  });
}

try {
  const h = await get('/healthz');
  check('health endpoint answers and reveals nothing', (h.status === 200 && h.text === 'ok') || (h.status === 503 && h.text === 'unavailable'), `${h.status}`);

  const login = await get('/login');
  check('login page answers', login.status === 200, `${login.status}`);
  const csp = header(login, 'content-security-policy');
  check('CSP with a nonce and no framing', /script-src [^;]*'nonce-[A-Za-z0-9+/=]+'/.test(csp) && csp.includes("frame-ancestors 'none'") && !csp.includes('unsafe-inline'));
  check('CSP connects back to the panel only', new RegExp(`connect-src 'self' ws://ottis-panel\\.localhost:${port}(;|$)`).test(csp));
  check('nosniff', header(login, 'x-content-type-options') === 'nosniff');
  check('Referrer-Policy no-referrer', header(login, 'referrer-policy') === 'no-referrer');
  check('Permissions-Policy present', header(login, 'permissions-policy').includes('camera=()'));
  check('COOP and CORP same-origin', header(login, 'cross-origin-opener-policy') === 'same-origin' && header(login, 'cross-origin-resource-policy') === 'same-origin');
  check('X-Frame-Options DENY', header(login, 'x-frame-options') === 'DENY');
  check('no X-Powered-By', !('x-powered-by' in login.headers));
  check('pages are not cached', header(login, 'cache-control').includes('no-store'));

  const root = await get('/');
  check('unauthenticated request redirected to /login', [302, 303, 307, 308].includes(root.status) && header(root, 'location').endsWith('/login'), `${root.status}`);
  const tokens = await get('/tokens');
  check('a protected page redirects too', [302, 303, 307, 308].includes(tokens.status), `${tokens.status}`);

  for (const [name, host] of [
    ['bad Host rejected', 'evil.example'],
    ['DNS rebinding Host rejected', `evil.example:${port}`],
    ['plain localhost rejected (cookies ignore ports)', `localhost:${port}`],
    ['127.0.0.1 rejected', `127.0.0.1:${port}`],
    ['another *.localhost rejected', `other.localhost:${port}`],
  ]) {
    const r = await get('/login', { host });
    check(name, r.status === 421, `${r.status}`);
  }

  const csrf = await get('/api/auth/sign-in/email', { origin: 'http://evil.example', 'content-type': 'application/json' }, 'POST', '{}');
  check('POST from a foreign Origin rejected', csrf.status === 403, `${csrf.status}`);
  const getAuth = await get('/api/auth/get-session');
  check('auth endpoints outside the allowlist are not served', getAuth.status === 404, `${getAuth.status}`);

  const path = '/ws/alerts';
  const badOrigin = await ws(path, { origin: 'http://evil.example' });
  check('WebSocket refuses a foreign Origin', badOrigin.kind === 'http' && badOrigin.status === 403, JSON.stringify(badOrigin));
  const inUrl = await ws(`${path}?token=ottis_x`, { origin });
  check('WebSocket refuses a token in the URL', inUrl.kind === 'http' && inUrl.status === 400, JSON.stringify(inUrl));
  const fake = `ottis_${'A'.repeat(64)}`;
  const badToken = await ws(path, { origin, send: JSON.stringify({ type: 'auth', token: fake }) });
  check('WebSocket refuses an unknown token', badToken.kind === 'closed' && badToken.code === 4401, JSON.stringify(badToken));
  const noToken = await ws(path, { origin });
  check('WebSocket refuses a client without token or session', noToken.kind === 'closed' && noToken.code === 4408, JSON.stringify(noToken));
  const noOrigin = await ws(path, {});
  check('WebSocket without Origin still needs a token', noOrigin.kind === 'closed' && noOrigin.code === 4408, JSON.stringify(noOrigin));
} catch (err) {
  check('panel reachable', false, err instanceof Error ? err.name : 'error');
}

console.log(failed ? `${failed} check(s) failed` : 'all checks passed');
process.exit(failed ? 1 : 0);
