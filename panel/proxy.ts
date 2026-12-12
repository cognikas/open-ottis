// First filter for page requests (Next 16 proxy). NOT the access check (every page, action and the
// WebSocket check session and role themselves). Fresh CSP nonce per request, no page caching,
// redirect to /login without a session cookie.
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { newNonce, pageCsp } from './lib/server/http-guard.ts';

const PUBLIC = new Set(['/login']);
const SESSION_COOKIE = 'ottis-manager.session_token';

export function proxy(request: NextRequest) {
  const nonce = newNonce();
  const port = Number(request.nextUrl.port || process.env.OTTIS_PANEL_PORT || 4784);
  const csp = pageCsp(nonce, { dev: process.env.NODE_ENV === 'development', port });
  const path = request.nextUrl.pathname;

  if (!PUBLIC.has(path) && !request.cookies.has(SESSION_COOKIE)) {
    const res = NextResponse.redirect(new URL('/login', request.url));
    res.headers.set('Cache-Control', 'no-store');
    return res;
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);
  const res = NextResponse.next({ request: { headers: requestHeaders } });
  res.headers.set('Content-Security-Policy', csp);
  res.headers.set('Cache-Control', 'no-store');
  return res;
}

export const config = {
  matcher: [
    {
      source: '/((?!api/|_next/static|_next/image|favicon.ico|healthz).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
