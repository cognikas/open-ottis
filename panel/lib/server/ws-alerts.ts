// /ws/alerts (docs/phase-1-g.md §6): a signed-in browser (cookie, allowed Origin only) or a token
// with alerts:subscribe in the FIRST MESSAGE, never the URL. A present Origin must always be
// allowed.
// Small messages, connection caps, heartbeat, idle timeout, re-validation every 60 s.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket, RawData } from 'ws';
import { isAllowedHost, isAllowedOrigin } from './http-guard.ts';
import { isValid } from './validate.ts';
import type { Alert } from './alerts.ts';
import type { TokenCheck } from './tokens.ts';

export const WS_PATH = '/ws/alerts';

export const CLOSE = {
  badMessage: 4400,
  unauthorized: 4401,
  forbidden: 4403,
  timeout: 4408,
  tooMany: 4429,
} as const;

export interface WsLimits {
  maxPayload: number;
  maxConnections: number;
  perPrincipal: number;
  authTimeoutMs: number;
  heartbeatMs: number;
  idleMs: number;
  revalidateMs: number;
  pollMs: number;
}

export const DEFAULT_LIMITS: WsLimits = Object.freeze({
  maxPayload: 1024,
  maxConnections: 50,
  perPrincipal: 3,
  authTimeoutMs: 5_000,
  heartbeatMs: 30_000,
  idleMs: 5 * 60_000,
  revalidateMs: 60_000,
  pollMs: 2_000,
});

/** A signed-in browser, as the session cookie says; `stillValid` re-checks it. */
export interface SessionPrincipal {
  sessionId: string;
  userId: string;
  stillValid: () => Promise<boolean>;
}

export interface WsDeps {
  hosts: readonly string[];
  origins: readonly string[];
  /** The session behind the request's cookie if it may subscribe (alerts:subscribe), else null. */
  sessionFor(req: IncomingMessage): Promise<SessionPrincipal | null>;
  /** verifyToken for alerts:subscribe ('use' at connect, 'revalidate' every 60 s). */
  checkToken(raw: string, mode: 'use' | 'revalidate'): Promise<TokenCheck>;
  /** Alerts newer than `since`, oldest first. */
  alertsSince(since: Date): Promise<Alert[]>;
  /** Called with connection outcomes (for the audit); never with a token. */
  onEvent?(event: { kind: 'connected' | 'refused' | 'closed'; via?: 'session' | 'token'; code?: number; userId?: string; tokenId?: string }): void;
  /** In-process notices: return an unsubscribe function. */
  subscribe?(handlers: { tokenRevoked(tokenId: string): void; killSwitch(): void; userChanged(userId: string): void; alertRaised(): void }): () => void;
  now?: () => number;
  limits?: Partial<WsLimits>;
}

interface Client {
  ws: WebSocket;
  state: 'auth' | 'checking' | 'ready';
  via?: 'session' | 'token';
  principal?: string;
  userId?: string;
  tokenId?: string;
  revalidate?: () => Promise<boolean>;
  lastSeen: number;
  alive: boolean;
  timers: NodeJS.Timeout[];
}

function refuseUpgrade(socket: Duplex, status: 400 | 403 | 404 | 503): void {
  const text = { 400: 'Bad Request', 403: 'Forbidden', 404: 'Not Found', 503: 'Service Unavailable' }[status];
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

export function createAlertsHub(deps: WsDeps) {
  const limits: WsLimits = { ...DEFAULT_LIMITS, ...deps.limits };
  const now = deps.now ?? Date.now;
  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxPayload, perMessageDeflate: false, clientTracking: false });
  const clients = new Set<Client>();
  let cursor = new Date(now());
  let polling = false;

  const perPrincipal = (principal: string) => [...clients].filter((c) => c.principal === principal).length;

  function close(c: Client, code: number, reason = ''): void {
    if (!clients.has(c)) return;
    clients.delete(c);
    for (const t of c.timers) clearInterval(t);
    deps.onEvent?.({ kind: 'closed', via: c.via, code, userId: c.userId, tokenId: c.tokenId });
    try {
      c.ws.close(code, reason);
    } catch {
      c.ws.terminate();
    }
    // A peer that ignores the close handshake is cut off.
    setTimeout(() => c.ws.terminate(), 2_000).unref();
  }

  function send(c: Client, msg: unknown): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  }

  function ready(c: Client, via: 'session' | 'token', principal: string, revalidate: () => Promise<boolean>): void {
    if (perPrincipal(principal) >= limits.perPrincipal) {
      deps.onEvent?.({ kind: 'refused', via, code: CLOSE.tooMany, userId: c.userId, tokenId: c.tokenId });
      close(c, CLOSE.tooMany, 'too many connections');
      return;
    }
    c.state = 'ready';
    c.via = via;
    c.principal = principal;
    c.revalidate = revalidate;
    c.timers.push(
      setInterval(() => {
        void (async () => {
          let ok = false;
          try {
            ok = await revalidate();
          } catch {
            ok = false;
          }
          if (!ok) close(c, CLOSE.unauthorized, 'no longer authorized');
        })();
      }, limits.revalidateMs),
    );
    deps.onEvent?.({ kind: 'connected', via, userId: c.userId, tokenId: c.tokenId });
    send(c, { type: 'ready', via });
  }

  async function authenticateToken(c: Client, raw: string): Promise<void> {
    const check = await deps.checkToken(raw, 'use');
    if (!clients.has(c)) return;
    if (!check.ok) {
      const code = check.reason === 'scope' ? CLOSE.forbidden : check.reason === 'rate-limited' ? CLOSE.tooMany : CLOSE.unauthorized;
      deps.onEvent?.({ kind: 'refused', via: 'token', code });
      close(c, code, 'refused');
      return;
    }
    c.userId = check.token.userId;
    c.tokenId = check.token.id;
    const revalidate = async () => {
      const again = await deps.checkToken(raw, 'revalidate');
      return again.ok && again.token.id === check.token.id;
    };
    ready(c, 'token', `token:${check.token.id}`, revalidate);
  }

  function onMessage(c: Client, data: RawData, isBinary: boolean): void {
    c.lastSeen = now();
    if (isBinary) return close(c, CLOSE.badMessage, 'text only');
    let msg: unknown;
    try {
      msg = JSON.parse(data.toString());
    } catch {
      return close(c, CLOSE.badMessage, 'bad message');
    }
    if (c.state === 'auth') {
      if (!isValid('wsAuth', msg)) return close(c, CLOSE.badMessage, 'expected auth');
      c.state = 'checking';
      void authenticateToken(c, msg.token).catch(() => close(c, CLOSE.unauthorized, 'refused'));
      return;
    }
    if (c.state !== 'ready' || !isValid('wsPing', msg)) return close(c, CLOSE.badMessage, 'unexpected message');
    send(c, { type: 'pong' });
  }

  async function poll(): Promise<void> {
    if (polling || clients.size === 0) return;
    polling = true;
    try {
      const alerts = await deps.alertsSince(cursor);
      for (const a of alerts) {
        const at = new Date(a.at);
        if (at > cursor) cursor = at;
        for (const c of clients) if (c.state === 'ready' && c.via) send(c, { type: 'alert', alert: a });
      }
    } catch {
      // Database down: nothing is sent (never stale); the next poll tries again.
    } finally {
      polling = false;
    }
  }

  const heartbeat = setInterval(() => {
    const t = now();
    for (const c of clients) {
      if (!c.alive || t - c.lastSeen > limits.idleMs) {
        if (!c.alive) {
          clients.delete(c);
          for (const x of c.timers) clearInterval(x);
          deps.onEvent?.({ kind: 'closed', via: c.via, code: 1006, userId: c.userId, tokenId: c.tokenId });
          c.ws.terminate();
        } else close(c, CLOSE.timeout, 'idle');
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {
        c.ws.terminate();
      }
    }
  }, limits.heartbeatMs);
  const poller = setInterval(() => void poll(), limits.pollMs);

  const revalidateWhere = (match: (c: Client) => boolean) => {
    for (const c of clients) {
      if (c.state !== 'ready' || !match(c) || !c.revalidate) continue;
      void c.revalidate().then(
        (ok) => (ok ? undefined : close(c, CLOSE.unauthorized, 'no longer authorized')),
        () => close(c, CLOSE.unauthorized, 'no longer authorized'),
      );
    }
  };
  const unsubscribe = deps.subscribe?.({
    tokenRevoked: (tokenId) => revalidateWhere((c) => c.tokenId === tokenId),
    killSwitch: () => revalidateWhere((c) => c.via === 'token'),
    userChanged: (userId) => revalidateWhere((c) => c.userId === userId),
    alertRaised: () => void poll(),
  });

  /** For the HTTP server's 'upgrade' event, already matched to WS_PATH. */
  async function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const url = req.url ?? '';
    if (url !== WS_PATH) return refuseUpgrade(socket, url.startsWith(`${WS_PATH}?`) ? 400 : 404);
    if (!isAllowedHost(req.headers.host, deps.hosts)) return refuseUpgrade(socket, 403);
    const origin = req.headers.origin;
    const hasOrigin = origin !== undefined;
    if (hasOrigin && !isAllowedOrigin(origin, deps.origins)) {
      deps.onEvent?.({ kind: 'refused', code: 403 });
      return refuseUpgrade(socket, 403);
    }
    if (clients.size >= limits.maxConnections) return refuseUpgrade(socket, 503);
    // The cookie counts only with an allowed Origin; without one, only a token (first message).
    let session: SessionPrincipal | null = null;
    if (hasOrigin) {
      try {
        session = await deps.sessionFor(req);
      } catch {
        session = null;
      }
    }
    if (socket.destroyed) return;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const c: Client = { ws, state: 'auth', lastSeen: now(), alive: true, timers: [] };
      clients.add(c);
      ws.on('pong', () => {
        c.alive = true;
      });
      ws.on('message', (data, isBinary) => onMessage(c, data, isBinary));
      ws.on('close', () => {
        if (clients.has(c)) {
          clients.delete(c);
          for (const t of c.timers) clearInterval(t);
          deps.onEvent?.({ kind: 'closed', via: c.via, code: 1000, userId: c.userId, tokenId: c.tokenId });
        }
      });
      ws.on('error', () => close(c, 1011));
      if (session) {
        c.userId = session.userId;
        ready(c, 'session', `session:${session.sessionId}`, session.stillValid);
        return;
      }
      const t = setTimeout(() => {
        if (c.state !== 'ready') {
          deps.onEvent?.({ kind: 'refused', via: 'token', code: CLOSE.timeout });
          close(c, CLOSE.timeout, 'auth timeout');
        }
      }, limits.authTimeoutMs);
      c.timers.push(t);
    });
  }

  return {
    handleUpgrade,
    size: () => clients.size,
    poll,
    async close(): Promise<void> {
      clearInterval(heartbeat);
      clearInterval(poller);
      unsubscribe?.();
      for (const c of [...clients]) close(c, 1001, 'shutting down');
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

export type AlertsHub = ReturnType<typeof createAlertsHub>;
