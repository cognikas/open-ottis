// Panel: Host and Origin allowlists (DNS rebinding, CSRF, CSWSH) and the security headers.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { baseSecurityHeaders, hostAllowlist, isAllowedHost, isAllowedOrigin, newNonce, originAllowlist, pageCsp, PANEL_HOST } from '../../panel/lib/server/http-guard.ts';

describe('Host allowlist', () => {
  const hosts = hostAllowlist(4784);
  test('ottis-panel.localhost on the panel port, nothing else (its cookie stays host-only)', () => {
    assert.equal(PANEL_HOST, 'ottis-panel.localhost');
    assert.deepEqual([...hosts], ['ottis-panel.localhost:4784']);
    assert.equal(isAllowedHost('ottis-panel.localhost:4784', hosts), true);
    assert.equal(isAllowedHost('OTTIS-PANEL.LOCALHOST:4784', hosts), true);
  });

  test('anything else is refused (rebinding, other ports, no port, lists, missing)', () => {
    for (const h of ['localhost:4784', '127.0.0.1:4784', 'other.localhost:4784', 'ottis-panel.localhost', 'ottis-panel.localhost:4785', 'evil.example:4784', 'evil.example', 'localhost', '127.0.0.1', 'localhost:80', '127.0.0.1:4785', '[::1]:4784', '0.0.0.0:4784', 'localhost:4784, evil.example', '', undefined, null, ['localhost:4784']]) {
      assert.equal(isAllowedHost(h, hosts), false, String(h));
    }
  });
});

describe('Origin allowlist', () => {
  const origins = originAllowlist(4784);
  test('only the panel itself', () => {
    assert.equal(isAllowedOrigin('http://ottis-panel.localhost:4784', origins), true);
    for (const o of ['http://localhost:4784', 'http://127.0.0.1:4784', 'https://ottis-panel.localhost:4784', 'http://ottis-panel.localhost:4785', 'https://localhost:4784', 'http://localhost:4785', 'http://evil.example', 'null', '', undefined, 'http://localhost:4784/']) {
      assert.equal(isAllowedOrigin(o, origins), false, String(o));
    }
  });
});

describe('security headers', () => {
  test('every response gets the base set', () => {
    const h = baseSecurityHeaders();
    assert.equal(h['X-Content-Type-Options'], 'nosniff');
    assert.equal(h['Referrer-Policy'], 'no-referrer');
    assert.equal(h['Cross-Origin-Opener-Policy'], 'same-origin');
    assert.equal(h['Cross-Origin-Resource-Policy'], 'same-origin');
    assert.equal(h['X-Frame-Options'], 'DENY');
    assert.match(h['Permissions-Policy'], /camera=\(\)/);
    assert.match(h['Content-Security-Policy'], /default-src 'none'/);
    assert.match(h['Content-Security-Policy'], /frame-ancestors 'none'/);
  });

  test('the page CSP: nonce scripts, no inline, no framing, connections back to the panel only', () => {
    const csp = pageCsp('bm9uY2U=', { dev: false, port: 4784 });
    assert.match(csp, /script-src 'self' 'nonce-bm9uY2U=' 'strict-dynamic'(;|$)/);
    assert.match(csp, /style-src 'self' 'nonce-bm9uY2U='/);
    assert.ok(!csp.includes('unsafe-inline') && !csp.includes('unsafe-eval'));
    assert.match(csp, /frame-ancestors 'none'/);
    assert.match(csp, /object-src 'none'/);
    assert.match(csp, /connect-src 'self' ws:\/\/ottis-panel\.localhost:4784(;|$)/);
    // TLS is not there yet (section 9): no upgrade-insecure-requests on plain http.
    assert.ok(!csp.includes('upgrade-insecure-requests'));
    assert.match(pageCsp('x', { dev: true, port: 4784 }), /'unsafe-eval'/);
  });

  test('nonces are fresh, base64, 16 bytes', () => {
    const a = newNonce();
    const b = newNonce();
    assert.notEqual(a, b);
    assert.equal(Buffer.from(a, 'base64').length, 16);
  });
});
