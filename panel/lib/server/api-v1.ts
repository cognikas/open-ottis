// The HTTP API, /api/v1 (docs/phase-2.md §4): a thin face over agent-api.ts. Bearer token on every
// call, JSON only, ajv on every input, masked output, generic error codes, no cookies. No Next imports.
import type { Db } from 'mongodb';
import type { ApiScope as Scope } from './access.ts';
import { engineAsk, policyGet, policyList, proposalCreate, proposalGet, proposalList } from './agent-api.ts';
import type { ApiError, ApiResult, TokenCaller } from './agent-api.ts';
import type { TokenCheck, TokenDenial } from './tokens.ts';
import { MAX_API_BODY } from './http-guard.ts';
import { isValid } from './validate.ts';
import type { SchemaName } from './validate.ts';

export interface ApiDeps {
  /** The panel's database after a ping (DbUnavailable otherwise). */
  db: () => Promise<Db>;
  /** verifyToken plus the use audit (token-service.ts, checkTokenUse). */
  checkToken: (raw: string, scope: Scope) => Promise<TokenCheck>;
  digestKey: () => Uint8Array;
  /** A refused call (bad token, wrong scope, rate limit): the route audits it, throttled. */
  onDenied?: (e: { reason: TokenDenial | 'no-token'; scope: Scope }) => void;
}

// The JSON body cap, shared with the tools service (http/guard.js, through http-guard.ts).
export { MAX_API_BODY };

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function json(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...HEADERS, ...extra } });
}

type Failure = ApiError | 'unauthorized' | 'forbidden' | 'method-not-allowed' | 'rate-limited' | 'unsupported-media-type';
const STATUS: Record<Failure, number> = {
  'bad-request': 400,
  unauthorized: 401,
  forbidden: 403,
  'not-found': 404,
  'method-not-allowed': 405,
  conflict: 409,
  'unsupported-media-type': 415,
  refused: 422,
  limit: 429,
  'rate-limited': 429,
  unavailable: 503,
};

function fail(error: Failure, more: { code?: string; detail?: string } = {}, extra: Record<string, string> = {}): Response {
  return json(STATUS[error], { error, ...(more.code ? { code: more.code } : {}), ...(more.detail ? { detail: more.detail } : {}) }, extra);
}

function reply<T>(r: ApiResult<T>, okStatus = 200): Response {
  if (r.ok) return json(okStatus, r.data);
  return fail(r.error, { code: r.code, detail: r.detail });
}

type Route =
  | { name: 'policy.list'; collection: string }
  | { name: 'policy.get'; collection: string; id: string }
  | { name: 'engine.ask' }
  | { name: 'proposals' }
  | { name: 'proposals.get'; id: string };

const ROUTES: { match: (p: string[]) => Route | null; methods: string[]; scope: Scope }[] = [
  { match: ([a, b, c]) => (a === 'policy' && b !== undefined && c === undefined ? { name: 'policy.list', collection: b } : null), methods: ['GET'], scope: 'policy:read' },
  { match: ([a, b, c, d]) => (a === 'policy' && b !== undefined && c !== undefined && d === undefined ? { name: 'policy.get', collection: b, id: c } : null), methods: ['GET'], scope: 'policy:read' },
  { match: (p) => (p.length === 2 && p[0] === 'engine' && p[1] === 'ask' ? { name: 'engine.ask' } : null), methods: ['POST'], scope: 'engine:ask' },
  { match: (p) => (p.length === 1 && p[0] === 'proposals' ? { name: 'proposals' } : null), methods: ['GET', 'POST'], scope: 'rules:propose' },
  { match: ([a, b, c]) => (a === 'proposals' && b !== undefined && c === undefined ? { name: 'proposals.get', id: b } : null), methods: ['GET'], scope: 'rules:propose' },
];

/** The path segments after /api/v1, decoded; null when the path is not one. */
export function apiSegments(pathname: string): string[] | null {
  if (!pathname.startsWith('/api/v1/')) return null;
  const raw = pathname.slice('/api/v1/'.length).replace(/\/$/, '').split('/');
  try {
    const out = raw.map((s) => decodeURIComponent(s));
    if (out.some((s) => s === '' || s === '.' || s === '..' || s.includes('/') || s.length > 200)) return null;
    return out;
  } catch {
    return null;
  }
}

const BEARER = /^Bearer ([A-Za-z0-9_]{1,200})$/;
const DENIAL_STATUS: Record<TokenDenial, Failure> = {
  malformed: 'unauthorized',
  unknown: 'unauthorized',
  revoked: 'unauthorized',
  expired: 'unauthorized',
  owner: 'unauthorized',
  scope: 'forbidden',
  'rate-limited': 'rate-limited',
  error: 'unavailable',
};

/** Reads a JSON body of at most MAX_API_BODY bytes (whatever the Content-Length says). */
async function readJson(req: Request): Promise<{ ok: true; value: unknown } | { ok: false; error: 'bad-request' | 'unsupported-media-type' }> {
  const type = (req.headers.get('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'application/json') return { ok: false, error: 'unsupported-media-type' };
  if (!req.body) return { ok: false, error: 'bad-request' };
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_API_BODY) {
      await reader.cancel().catch(() => undefined);
      return { ok: false, error: 'bad-request' };
    }
    chunks.push(value);
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, error: 'bad-request' };
  }
}

/** Query parameters as an object: digits become integers; repeated or unknown keys fail validation. */
function queryObject(url: URL): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [k, v] of url.searchParams) {
    if (k in out) return null;
    out[k] = /^[0-9]{1,6}$/.test(v) ? Number(v) : v;
  }
  return out;
}

function valid<K extends SchemaName>(name: K, value: unknown): boolean {
  return isValid(name, value);
}

/** Handles one /api/v1 request. Never throws: anything unexpected is 503, with no detail. */
export async function handleApi(req: Request, deps: ApiDeps): Promise<Response> {
  try {
    return await route(req, deps);
  } catch (err) {
    console.error(`api: request failed (${err instanceof Error ? err.name : 'unknown'})`);
    return fail('unavailable');
  }
}

async function route(req: Request, deps: ApiDeps): Promise<Response> {
  const url = new URL(req.url);
  const segments = apiSegments(url.pathname);
  if (!segments) return fail('not-found');
  let found: { route: Route; methods: string[]; scope: Scope } | null = null;
  for (const r of ROUTES) {
    const m = r.match(segments);
    if (m) {
      found = { route: m, methods: r.methods, scope: r.scope };
      break;
    }
  }
  if (!found) return fail('not-found');
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  if (!found.methods.includes(method)) return fail('method-not-allowed', {}, { Allow: found.methods.join(', ') });

  const header = req.headers.get('authorization');
  const bearer = header ? BEARER.exec(header.trim()) : null;
  if (!bearer) {
    deps.onDenied?.({ reason: 'no-token', scope: found.scope });
    return fail('unauthorized', {}, { 'WWW-Authenticate': 'Bearer' });
  }
  const check = await deps.checkToken(bearer[1] ?? '', found.scope);
  if (!check.ok) {
    deps.onDenied?.({ reason: check.reason, scope: found.scope });
    const status = DENIAL_STATUS[check.reason];
    return fail(status, {}, status === 'unauthorized' ? { 'WWW-Authenticate': 'Bearer' } : {});
  }
  const caller: TokenCaller = { tokenId: check.token.id, userId: check.token.userId, role: check.token.role, kind: check.token.kind, purpose: check.token.purpose };
  const query = queryObject(url);
  if (!query) return fail('bad-request');

  const r = found.route;
  if (method === 'GET') {
    if (r.name === 'policy.list') {
      if (!valid('policyPath', { collection: r.collection }) || !valid('apiPage', query)) return fail(valid('policyPath', { collection: r.collection }) ? 'bad-request' : 'not-found');
      return reply(await policyList(await deps.db(), r.collection as never, query as { limit?: number; offset?: number }));
    }
    if (r.name === 'policy.get') {
      if (!valid('policyPath', { collection: r.collection, id: r.id })) return fail('not-found');
      if (Object.keys(query).length) return fail('bad-request');
      return reply(await policyGet(await deps.db(), r.collection as never, r.id));
    }
    if (r.name === 'proposals') {
      if (!valid('apiProposalQuery', query)) return fail('bad-request');
      return reply(await proposalList(await deps.db(), caller, query as never));
    }
    if (r.name === 'proposals.get') {
      if (!valid('proposalId', { id: r.id })) return fail('not-found');
      if (Object.keys(query).length) return fail('bad-request');
      return reply(await proposalGet(await deps.db(), caller, r.id));
    }
    return fail('not-found');
  }

  // POST
  if (Object.keys(query).length) return fail('bad-request');
  const body = await readJson(req);
  if (!body.ok) return fail(body.error);
  if (r.name === 'engine.ask') {
    if (!valid('engineAsk', body.value)) return fail('bad-request');
    return reply(await engineAsk(await deps.db(), body.value as never));
  }
  if (r.name === 'proposals') {
    if (!valid('proposalCreate', body.value)) return fail('bad-request');
    return reply(await proposalCreate(await deps.db(), caller, body.value as never, { digestKey: deps.digestKey() }), 201);
  }
  return fail('not-found');
}
