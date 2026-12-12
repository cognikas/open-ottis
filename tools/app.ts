// The request handler of ottis-tools (docs/phase-2b.md §2, §3, §5): the guards (tools/http.ts), GET /healthz,
// and a table of routes under /tools/v1/, each with the token kind and scope it needs.
// Order for a route: guards, route match (404, 405), declared body size (413, before any token work),
// the token step (401, 403, 429, 503), the body (413, 415, 400), then the route.
// The table refuses a duplicate name, or two routes of one method that could match the same path.
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Db } from 'mongodb';
import type { ToolsScope, ToolsTokenKind } from 'ottis/auth/tokens';
import type { RaiseAlert } from './alerts.ts';
import type { AuditWriter } from './audit.ts';
import { NO_EVENTS, runCall } from './call.ts';
import type { EventHooks, ToolHandlers } from './call.ts';
import { DEFINITIONS_BODY, DEFINITIONS_ETAG } from './defs/index.ts';
import { API_PREFIX, declaredLength, guardRequest, MAX_API_BODY, readJson, refuseAndClose, sendBytes, sendError, sendJson, setBaseHeaders } from './http.ts';
import type { PolicyHolder } from './policy.ts';
import type { GateResult, TokenGate, ToolsCaller } from './tokens.ts';

/** The OpenWA adapter's `health()`; health is `unavailable` without one. */
export interface OpenWaProbe {
  health(): Promise<boolean>;
}

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  caller: ToolsCaller;
  params: Record<string, string>;
  query: URLSearchParams;
  /** The parsed JSON body (body: 'json'); undefined otherwise. */
  body: unknown;
  now: Date;
}

export interface Route {
  /** Unique. For the audit of a refused token. */
  name: string;
  method: 'GET' | 'POST';
  /** The path after /tools/v1/: literal and `:param` segments. A param gets the decoded segment. */
  path: string;
  kind: ToolsTokenKind;
  scope: ToolsScope | readonly ToolsScope[];
  /** 'json': read and parsed here (at most 64 KiB); 'raw': the route reads the stream itself (capStream); 'none': no body at all. */
  body: 'none' | 'json' | 'raw';
  /** The largest body this route accepts (raw routes); JSON routes use 64 KiB. */
  maxBody?: number;
  handle: (ctx: RouteContext) => Promise<void>;
}

export interface AppDeps {
  hosts: readonly string[];
  db: () => Db;
  policy: PolicyHolder;
  gate: TokenGate;
  audit: AuditWriter;
  raise: RaiseAlert;
  /** The audit's input-hash key, read per call. */
  hashKey: () => string;
  openwa?: OpenWaProbe | null;
  events?: EventHooks;
  handlers?: ToolHandlers;
  routes?: readonly Route[];
  now?: () => Date;
}

/** The path segments after /tools/v1/, decoded; null when a segment does not decode. */
export function segmentsOf(path: string): string[] | null {
  try {
    return path.slice(API_PREFIX.length).replace(/\/$/, '').split('/').map((s) => decodeURIComponent(s));
  } catch {
    return null;
  }
}

type Pattern = readonly ({ literal: string } | { param: string })[];
const LITERAL = /^[a-z0-9]+([._-][a-z0-9]+)*$/;
const PARAM = /^:[a-z][A-Za-z0-9]*$/;

/** A route's path pattern, checked. Throws on a malformed one (a bug, found at start). */
export function compilePath(path: string): Pattern {
  const parts = path.split('/');
  const params = new Set<string>();
  return Object.freeze(
    parts.map((p) => {
      if (PARAM.test(p)) {
        if (params.has(p)) throw new TypeError(`route path ${path}: ${p} twice`);
        params.add(p);
        return { param: p.slice(1) };
      }
      if (!LITERAL.test(p)) throw new TypeError(`route path ${path}: bad segment`);
      return { literal: p };
    }),
  );
}

function matchPattern(pattern: Pattern, segments: readonly string[]): Record<string, string> | null {
  if (pattern.length !== segments.length) return null;
  const params: Record<string, string> = {};
  for (const [i, part] of pattern.entries()) {
    const s = segments[i] as string;
    if ('literal' in part) {
      if (part.literal !== s) return null;
    } else params[part.param] = s;
  }
  return params;
}

/** True when some path matches both patterns: same length, and no position where two literals differ. */
function overlaps(a: Pattern, b: Pattern): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    return !y || !('literal' in x) || !('literal' in y) || x.literal === y.literal;
  });
}

interface CompiledRoute {
  route: Route;
  pattern: Pattern;
}

/** The route table, checked: unique names, and no two routes of one method that can match one path. */
export function routeTable(routes: readonly Route[]): readonly CompiledRoute[] {
  const out: CompiledRoute[] = [];
  for (const route of routes) {
    const pattern = compilePath(route.path);
    for (const other of out) {
      if (other.route.name === route.name) throw new TypeError(`route ${route.name}: the name is taken`);
      if (other.route.method === route.method && overlaps(other.pattern, pattern)) throw new TypeError(`route ${route.name}: overlaps route ${other.route.name}`);
    }
    out.push({ route, pattern });
  }
  return Object.freeze(out);
}

const HEALTH_CACHE_MS = 5_000;
const HEALTH_TIMEOUT_MS = 3_000;

function within<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref();
  });
  return Promise.race([p.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

const DENIAL_HTTP = {
  malformed: 'unauthorized',
  unknown: 'unauthorized',
  revoked: 'unauthorized',
  expired: 'unauthorized',
  owner: 'unauthorized',
  binding: 'unauthorized',
  scope: 'forbidden',
  'rate-limited': 'rate-limited',
  error: 'unavailable',
} as const;

// Exported for the session API's long poll, whose token is checked again while it waits.
export function sendDenial(res: ServerResponse, r: Extract<GateResult, { ok: false }>): void {
  const code = DENIAL_HTTP[r.reason];
  const headers: Record<string, string> = {};
  if (code === 'unauthorized') headers['WWW-Authenticate'] = 'Bearer';
  if (code === 'rate-limited' && r.retryAfterSec) headers['Retry-After'] = String(r.retryAfterSec);
  sendError(res, code, headers);
}

export function createToolsApp(deps: AppDeps) {
  const now = deps.now ?? (() => new Date());
  const callDeps = { events: deps.events ?? NO_EVENTS, handlers: deps.handlers ?? {}, policy: deps.policy, audit: deps.audit, raise: deps.raise, hashKey: deps.hashKey, now };

  const ROUTES = routeTable([
    {
      name: 'definitions',
      method: 'GET',
      path: 'definitions',
      kind: 'loop',
      scope: 'tools:loop',
      body: 'none',
      handle: async ({ res }) => sendBytes(res, 200, DEFINITIONS_BODY, { 'Content-Type': 'application/json; charset=utf-8', ETag: DEFINITIONS_ETAG }),
    },
    {
      name: 'call',
      method: 'POST',
      path: 'call',
      kind: 'loop',
      scope: 'tools:loop',
      body: 'json',
      handle: async ({ res, caller, body }) => {
        const answer = await runCall(callDeps, caller, body);
        sendJson(res, answer.status, answer.body);
      },
    },
    ...(deps.routes ?? []),
  ] satisfies Route[]);

  // Health: ok only when Mongo, the policy and OpenWA all answer; cached briefly and shared.
  let health: { at: number; ok: boolean } = { at: 0, ok: false };
  let pending: Promise<boolean> | null = null;
  async function probe(): Promise<boolean> {
    const mongo = within(
      deps
        .db()
        .command({ ping: 1 }, { timeoutMS: HEALTH_TIMEOUT_MS })
        .then((r) => r.ok === 1),
      HEALTH_TIMEOUT_MS,
      false,
    );
    const openwa = deps.openwa ? within(deps.openwa.health().then((ok) => ok === true), HEALTH_TIMEOUT_MS, false) : Promise.resolve(false);
    const [m, o] = await Promise.all([mongo, openwa]);
    return m && o && deps.policy.state().ok;
  }
  function healthy(): Promise<boolean> {
    if (Date.now() - health.at < HEALTH_CACHE_MS) return Promise.resolve(health.ok);
    return (pending ??= probe()
      .catch(() => false)
      .then((ok) => {
        health = { at: Date.now(), ok };
        return ok;
      })
      .finally(() => (pending = null)));
  }

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    setBaseHeaders(res);
    const g = guardRequest(req, deps.hosts);
    if (!g.ok) return refuseAndClose(res, g.code);
    if (g.kind === 'health') {
      const ok = await healthy();
      return sendBytes(res, ok ? 200 : 503, Buffer.from(ok ? 'ok' : 'unavailable'), { 'Content-Type': 'text/plain; charset=utf-8' });
    }
    const segments = segmentsOf(g.path);
    if (!segments) return refuseAndClose(res, 'not-found');
    const matches = ROUTES.map((c) => ({ r: c.route, params: matchPattern(c.pattern, segments) })).filter((m) => m.params !== null);
    if (matches.length === 0) return refuseAndClose(res, 'not-found');
    const hit = matches.find((m) => m.r.method === req.method);
    if (!hit) return refuseAndClose(res, 'method-not-allowed');
    const route = hit.r;
    // A route that takes no body refuses any, declared or chunked.
    if (route.body === 'none' && (req.headers['transfer-encoding'] !== undefined || (declaredLength(req) ?? 0) > 0)) return refuseAndClose(res, 'bad-request');
    const declared = declaredLength(req);
    if (declared !== null && Number.isNaN(declared)) return refuseAndClose(res, 'bad-request');
    const cap = route.body === 'json' ? MAX_API_BODY : (route.maxBody ?? 0);
    if (route.body !== 'none' && declared !== null && declared > cap) return refuseAndClose(res, 'too-large');

    const gate = await deps.gate.check(req.headers.authorization, { kind: route.kind, scope: route.scope, route: route.name });
    if (!gate.ok) {
      res.setHeader('Connection', 'close');
      return sendDenial(res, gate);
    }

    let body: unknown;
    if (route.body === 'json') {
      const r = await readJson(req, MAX_API_BODY);
      if (!r.ok) return refuseAndClose(res, r.code);
      body = r.value;
    }
    await route.handle({ req, res, caller: gate.caller, params: hit.params as Record<string, string>, query: g.query, body, now: now() });
  }

  /** The node:http request listener. Never throws; anything unexpected is 503 with no detail. */
  function handle(req: IncomingMessage, res: ServerResponse): void {
    serve(req, res).catch((err: unknown) => {
      console.error(`ottis-tools: request failed (${err instanceof Error ? err.name : 'unknown'})`);
      if (!res.headersSent) refuseAndClose(res, 'unavailable');
      else res.end();
    });
  }

  return { handle, healthy, routes: ROUTES.map((c) => c.route) };
}
