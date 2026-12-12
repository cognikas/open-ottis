// Better Auth over HTTP, allowlisted (docs/phase-1-g.md §3): only the sign-in steps and sign-out
// are reachable from a browser; everything else answers 404.
import { auth } from '../../../../lib/server/auth-next.ts';

const ALWAYS = new Set(['/sign-in/email', '/sign-out']);
// The second sign-in step runs in "sign-in mode" (no session): Better Auth limits it to 5 attempts
// per challenge.
const WITHOUT_SESSION = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code']);

const NO_STORE = { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8' };
const notFound = () => new Response('Not found', { status: 404, headers: NO_STORE });
const unavailable = () => new Response('Unavailable', { status: 503, headers: NO_STORE });

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.search !== '') return notFound();
  const path = url.pathname.startsWith('/api/auth/') ? url.pathname.slice('/api/auth'.length) : '';
  if (!ALWAYS.has(path) && !WITHOUT_SESSION.has(path)) return notFound();
  try {
    if (WITHOUT_SESSION.has(path)) {
      const session = await auth().api.getSession({ headers: request.headers, query: { disableCookieCache: true } });
      if (session) return notFound();
    }
    const res = await auth().handler(request);
    const headers = new Headers(res.headers);
    headers.set('Cache-Control', 'no-store');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } catch {
    return unavailable();
  }
}

export function GET(): Response {
  return notFound();
}
export const PUT = GET;
export const PATCH = GET;
export const DELETE = GET;
