// Pure HTTP guards shared by the panel and the tools service: the exact Host allowlist (DNS rebinding), the
// API path rule, the JSON body cap and the base security headers (docs/phase-1-g.md; docs/phase-2b.md §2). No I/O.

/** The largest JSON body either API reads, whatever the Content-Length says. */
export const MAX_API_BODY = 64 * 1024;

/** Exact match, case-insensitive; a missing, repeated or odd Host is refused. */
export function isAllowedHost(host, allowlist) {
  if (typeof host !== 'string' || host.length === 0 || host.length > 300 || host.includes(',')) return false;
  return allowlist.includes(host.trim().toLowerCase());
}

/**
 * A request to a token API under `prefix`: a plain path with no dot segments, encoded dot, slash, backslash
 * or NUL, and no empty segment. The query string is not part of the check.
 */
export function isApiPath(url, prefix = '/api/v1/') {
  if (typeof url !== 'string' || typeof prefix !== 'string' || !prefix.startsWith('/') || !prefix.endsWith('/')) return false;
  const path = url.split('?', 1)[0] ?? '';
  if (!path.startsWith(prefix) || path.length > 600) return false;
  const segments = path.slice(prefix.length).split('/');
  if (segments.at(-1) === '') segments.pop();
  if (segments.length === 0) return false;
  return segments.every((s) => s !== '' && s !== '.' && s !== '..' && /^[A-Za-z0-9._~:%-]+$/.test(s) && !/%(2e|2f|5c|00)/i.test(s));
}

/** Headers on every response. */
export function baseSecurityHeaders() {
  return {
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy':
      'accelerometer=(), autoplay=(), camera=(), display-capture=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), midi=(), payment=(), publickey-credentials-get=(), usb=(), browsing-topics=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
    'Origin-Agent-Cluster': '?1',
    'X-DNS-Prefetch-Control': 'off',
    'X-Permitted-Cross-Domain-Policies': 'none',
  };
}
