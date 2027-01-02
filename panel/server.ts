// Ottis manager's HTTP server: Next behind a first filter (Host allowlist, method and size limits,
// forwarding headers dropped, security headers), a health endpoint, and /ws/alerts (docs/phase-1-g.md §6, §9).
//
//   node server.ts          production (after `next build`), NODE_ENV=production
//   node server.ts --dev    development (next dev with Turbopack)
//
// Missing or weak configuration stops it before it listens.
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ANY_IPV4, LOOPBACK_IPV4, LOOPBACK_IPV6 } from 'ottis/http/addresses';
import type { PanelConfig } from './lib/server/config.ts';

const DIR = dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes('--dev');
const importCheck = process.argv.includes('--import-check');
(process.env as Record<string, string | undefined>).NODE_ENV ??= dev ? 'development' : 'production';
process.env.NEXT_TELEMETRY_DISABLED = '1';
// Outside Docker the secrets come from the repo's .env (inside, from /run/secrets).
process.env.OTTIS_PANEL_DOTENV ??= join(DIR, '..', '.env');

const { authorize } = await import('./lib/server/access.ts');
const { alertsSince } = await import('./lib/server/alerts.ts');
const { audit } = await import('./lib/server/audit.ts');
const { createAuth, sharedAuth } = await import('./lib/server/auth.ts');
const { ConfigError } = await import('./lib/server/config.ts');
const { client, config, db } = await import('./lib/server/db.ts');
const events = await import('./lib/server/events.ts');
const { baseSecurityHeaders, CLIENT_IP_HEADER, isAllowedHost, isApiPath, PANEL_HOST, postOriginAllowed, SAFE_METHODS, SPOOFABLE_HEADERS } = await import('./lib/server/http-guard.ts');
const { checkTokenUse } = await import('./lib/server/token-service.ts');
const { createAlertsHub, WS_PATH } = await import('./lib/server/ws-alerts.ts');
const next = (await import('next')).default;

if (importCheck) {
  // Used by the image build: every module the server needs resolves in the final image.
  console.log('import check: ok');
  process.exit(0);
}

let cfg: PanelConfig;
try {
  cfg = config();
} catch (err) {
  console.error(`ottis-panel: refusing to start: ${err instanceof ConfigError ? err.message : 'configuration could not be read'}`);
  process.exit(1);
}

/** Loopback, or every interface inside the container: the tools service's rule. */
const PANEL_LISTEN: readonly string[] = [LOOPBACK_IPV4, LOOPBACK_IPV6, ANY_IPV4];
const listen = process.env.OTTIS_PANEL_LISTEN ?? LOOPBACK_IPV4;
if (!PANEL_LISTEN.includes(listen)) {
  console.error(`ottis-panel: refusing to start: OTTIS_PANEL_LISTEN must be ${LOOPBACK_IPV4}, ${LOOPBACK_IPV6} or ${ANY_IPV4} (inside the container)`);
  process.exit(1);
}

const auth = sharedAuth('server', () => createAuth({ db: db(), client: client(), config: cfg }));

function nextOptions() {
  if (dev) return { dev: true, dir: DIR, turbopack: true };
  // The build's own configuration (no next.config.ts to compile at run time).
  const files = JSON.parse(readFileSync(join(DIR, '.next', 'required-server-files.json'), 'utf8')) as { config: Record<string, unknown> };
  // Server Actions accept only the run-time Host allowlist.
  const experimental = (files.config.experimental ?? {}) as { serverActions?: Record<string, unknown> };
  files.config.experimental = { ...experimental, serverActions: { ...experimental.serverActions, allowedOrigins: [...cfg.hosts] } };
  process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(files.config);
  return { dev: false, dir: DIR, conf: files.config };
}

const app = next({ ...nextOptions(), hostname: PANEL_HOST, port: cfg.port, quiet: !dev } as Parameters<typeof next>[0]);
const handle = app.getRequestHandler();
await app.prepare();
const nextUpgrade = dev ? app.getUpgradeHandler() : null;

// Audit refusals on the WebSocket, at most 30 a minute.
let refusedThisMinute = 0;
setInterval(() => (refusedThisMinute = 0), 60_000).unref();

const hub = createAlertsHub({
  hosts: cfg.hosts,
  origins: cfg.origins,
  async sessionFor(req) {
    if (!req.headers.cookie) return null;
    const headers = new Headers({ cookie: String(req.headers.cookie) });
    const check = async () => {
      const s = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
      if (!s) return null;
      const u = s.user as typeof s.user & { role?: unknown; banned?: unknown; twoFactorEnabled?: unknown };
      const ok = authorize(
        { userId: u.id, role: u.role, banned: u.banned, twoFactorEnabled: u.twoFactorEnabled, sessionCreatedAt: new Date(s.session.createdAt), sessionExpiresAt: new Date(s.session.expiresAt) },
        { permission: 'alerts:subscribe', now: Date.now() },
      );
      return ok.ok ? { sessionId: s.session.id, userId: u.id } : null;
    };
    const first = await check();
    if (!first) return null;
    return { ...first, stillValid: async () => (await check())?.sessionId === first.sessionId };
  },
  checkToken: (raw, mode) => checkTokenUse(auth, db(), raw, 'alerts:subscribe', mode),
  alertsSince: (since) => alertsSince(db(), since),
  onEvent(e) {
    if (e.kind !== 'refused' || refusedThisMinute >= 30) return;
    refusedThisMinute += 1;
    void audit(db(), { type: 'access.denied', outcome: 'denied', actor: e.userId ? { userId: e.userId } : undefined, meta: { what: 'ws:alerts', code: e.code ?? 0, via: e.via ?? 'none' } });
  },
  subscribe(h) {
    const offs = [
      events.on('token.revoked', ({ tokenId }) => h.tokenRevoked(tokenId)),
      events.on('token.killswitch', () => h.killSwitch()),
      events.on('user.changed', ({ userId }) => h.userChanged(userId)),
      events.on('alert.raised', () => h.alertRaised()),
    ];
    return () => offs.forEach((off) => off());
  },
});

const BASE_HEADERS = Object.entries(baseSecurityHeaders());
const MAX_URL = 2048;
const MAX_BODY = 64 * 1024;

function plain(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}

let health = { at: 0, ok: false };
async function healthy(): Promise<boolean> {
  if (Date.now() - health.at < 10_000) return health.ok;
  let ok = false;
  try {
    ok = (await db().command({ ping: 1 }, { timeoutMS: 2000 })).ok === 1;
  } catch {
    ok = false;
  }
  health = { at: Date.now(), ok };
  return ok;
}

function scrubForwarding(req: IncomingMessage): void {
  for (const h of SPOOFABLE_HEADERS) Reflect.deleteProperty(req.headers, h);
  // Better Auth's rate limits key on the socket's address, never a client-sent header.
  req.headers[CLIENT_IP_HEADER] = req.socket.remoteAddress ?? 'unknown';
}

const server = createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
  for (const [k, v] of BASE_HEADERS) res.setHeader(k, v);
  scrubForwarding(req);
  if (!isAllowedHost(req.headers.host, cfg.hosts)) return plain(res, 421, 'Misdirected request');
  const url = req.url ?? '/';
  if (url.length > MAX_URL || !url.startsWith('/')) return plain(res, 414, 'URI too long');
  const method = req.method ?? 'GET';
  if (!SAFE_METHODS.has(method) && method !== 'POST') return plain(res, 405, 'Method not allowed');
  if (method === 'OPTIONS') return plain(res, 405, 'Method not allowed');
  // The token API (/api/v1) takes Bearer tokens only: no cookie reaches it.
  if (isApiPath(url)) Reflect.deleteProperty(req.headers, 'cookie');
  // CSRF, first line (docs/phase-1-g.md §3): a state-changing request must come from the panel's own
  // pages; on the token API no Origin is fine (not a browser), a foreign Origin never is.
  if (method === 'POST' && !postOriginAllowed(url, req.headers.origin, cfg.origins)) return plain(res, 403, 'Forbidden');
  const length = Number(req.headers['content-length'] ?? 0);
  if (Number.isNaN(length) || length > MAX_BODY) return plain(res, 413, 'Payload too large');
  if (url === '/healthz' || url.startsWith('/healthz?')) {
    if (method !== 'GET' && method !== 'HEAD') return plain(res, 405, 'Method not allowed');
    void healthy().then((ok) => plain(res, ok ? 200 : 503, ok ? 'ok' : 'unavailable'));
    return;
  }
  if (url === WS_PATH || url.startsWith(`${WS_PATH}?`)) return plain(res, 426, 'Upgrade required');
  Promise.resolve(handle(req, res)).catch(() => {
    if (!res.headersSent) plain(res, 500, 'Unavailable');
    else res.end();
  });
});

server.on('upgrade', (req, socket, head) => {
  scrubForwarding(req);
  const url = req.url ?? '';
  if (url === WS_PATH || url.startsWith(`${WS_PATH}?`)) {
    void hub.handleUpgrade(req, socket, head);
    return;
  }
  if (nextUpgrade && url.startsWith('/_next/') && isAllowedHost(req.headers.host, cfg.hosts)) {
    void nextUpgrade(req, socket, head);
    return;
  }
  socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  socket.destroy();
});

server.listen(cfg.port, listen, () => {
  console.log(`ottis-panel: listening on ${listen}:${cfg.port} (${dev ? 'development' : 'production'})`);
});

let stopping = false;
async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`ottis-panel: ${signal}, stopping`);
  server.close();
  await hub.close().catch(() => undefined);
  await client().close().catch(() => undefined);
  process.exit(0);
}
process.on('SIGTERM', () => void stop('SIGTERM'));
process.on('SIGINT', () => void stop('SIGINT'));
