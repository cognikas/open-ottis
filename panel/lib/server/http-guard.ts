// Host and Origin allowlists and the security headers (docs/phase-1-g.md, A01/A02). Pure: no I/O.
// The shared parts (Host check, API path rule, body cap, base headers) live in http/guard.js and
// are re-exported.
import { baseSecurityHeaders, isAllowedHost, isApiPath as isApiPathUnder, MAX_API_BODY } from 'ottis/http/guard';

export { baseSecurityHeaders, isAllowedHost, MAX_API_BODY };

/**
 * The panel's only host name: a *.localhost name resolves to loopback and its cookie is
 * host-only, so no other localhost port sees it.
 */
export const PANEL_HOST = 'ottis-panel.localhost';

/** The Host header value the panel answers to: ottis-panel.localhost:<port>, nothing else. */
export function hostAllowlist(port: number): readonly string[] {
  return Object.freeze([`${PANEL_HOST}:${port}`]);
}

/** The Origin allowed to send state-changing requests and to open the WebSocket with a cookie. */
export function originAllowlist(port: number): readonly string[] {
  return Object.freeze([`http://${PANEL_HOST}:${port}`]);
}

export function isAllowedOrigin(origin: unknown, allowlist: readonly string[]): boolean {
  if (typeof origin !== 'string' || origin.length === 0 || origin.length > 300) return false;
  return allowlist.includes(origin.trim().toLowerCase());
}

export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * A request to the token API (/api/v1, docs/phase-2.md §4): a plain path (no dot segment,
 * encoded dot, slash or backslash, empty segment). Cookies are stripped; no Origin is accepted,
 * a foreign one never.
 */
export function isApiPath(url: string): boolean {
  return isApiPathUnder(url, '/api/v1/');
}

/** The Origin rule for a state-changing request: the panel's own; on the token API, also none. */
export function postOriginAllowed(url: string, origin: unknown, allowlist: readonly string[]): boolean {
  if (isApiPath(url) && origin === undefined) return true;
  return isAllowedOrigin(origin, allowlist);
}

/**
 * The CSP for pages: scripts with the request's nonce (strict-dynamic), own CSS or nonce
 * styles, no frames or plugins, connections only to the panel.
 */
export function pageCsp(nonce: string, opts: { dev: boolean; port: number }): string {
  const ws = `ws://${PANEL_HOST}:${opts.port}`;
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${opts.dev ? " 'unsafe-eval'" : ''}`,
    opts.dev ? "style-src 'self' 'unsafe-inline'" : `style-src 'self' 'nonce-${nonce}'`,
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${ws}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "worker-src 'self'",
    "manifest-src 'self'",
  ].join('; ');
}

/** A nonce: 16 random bytes, base64. */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/** Request headers a client may not set: the server sets or drops them (forwarding, client IP). */
export const SPOOFABLE_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'forwarded',
  'x-real-ip',
  'x-ottis-client-ip',
] as const;
export const CLIENT_IP_HEADER = 'x-ottis-client-ip';
