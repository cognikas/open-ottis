// Panel: the token API (/api/v1) without a database: routing, Bearer check, validation before any read, generic errors,
// the Origin rule, input schemas and views. Fake values only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { apiSegments, handleApi, MAX_API_BODY } from '../../panel/lib/server/api-v1.ts';
import { apiDoc } from '../../panel/lib/server/agent-api.ts';
import { DbUnavailable } from '../../panel/lib/server/db.ts';
import { isApiPath, postOriginAllowed } from '../../panel/lib/server/http-guard.ts';
import { beforeOf, hiddenDocs, hideChange, localDay, neverShown, newProposalId, proposalView, quotaPrefix } from '../../panel/lib/server/proposals.ts';
import { isValid } from '../../panel/lib/server/validate.ts';

const BASE = 'http://ottis-panel.localhost:4784';
const TOKEN = `ottis_${'abcdEFGH'.repeat(8)}`;
const OK_TOKEN = { ok: true, token: { id: 'tok1', userId: 'u1', kind: 'agent', scopes: ['policy:read', 'rules:propose'], role: 'admin', purpose: 'fake agent' } };

/** Fake dependencies: the database must not be reached unless a test says so. */
function deps(over = {}) {
  const seen = { checks: [], denied: [], dbCalls: 0 };
  return {
    seen,
    deps: {
      db: async () => {
        seen.dbCalls += 1;
        if (over.db) return over.db();
        throw new Error('the database was reached');
      },
      checkToken: async (raw, scope) => {
        seen.checks.push({ raw, scope });
        return over.check ? over.check(raw, scope) : OK_TOKEN;
      },
      digestKey: () => Buffer.alloc(32, 7),
      onDenied: (e) => seen.denied.push(e),
    },
  };
}

const req = (path, { method = 'GET', token = TOKEN, body, type = 'application/json', headers = {} } = {}) =>
  new Request(`${BASE}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': type } : {}), ...headers },
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
  });

async function call(path, opts, over) {
  const d = deps(over);
  const res = await handleApi(req(path, opts), d.deps);
  const text = await res.text();
  return { res, body: text ? JSON.parse(text) : null, seen: d.seen };
}

describe('api v1: routing and the token', () => {
  test('unknown paths are 404 before any token check; a known path with the wrong method is 405', async () => {
    for (const path of ['/api/v1/', '/api/v1/nothing', '/api/v1/policy', '/api/v1/policy/rules/x/y', '/api/v1/engine', '/api/v1/proposals/a/b']) {
      const r = await call(path);
      assert.equal(r.res.status, 404, path);
      assert.deepEqual(r.body, { error: 'not-found' });
      assert.equal(r.seen.checks.length, 0, path);
    }
    const r = await call('/api/v1/engine/ask');
    assert.equal(r.res.status, 405);
    assert.equal(r.res.headers.get('allow'), 'POST');
  });

  test('no Bearer token: 401 with WWW-Authenticate, audited as a denial, nothing read', async () => {
    for (const headers of [{}, { authorization: 'Basic abc' }, { authorization: `Bearer ${TOKEN} extra` }, { authorization: 'Bearer ' }]) {
      const r = await call('/api/v1/policy/rules', { token: null, headers });
      assert.equal(r.res.status, 401, JSON.stringify(headers));
      assert.equal(r.res.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(r.seen.denied, [{ reason: 'no-token', scope: 'policy:read' }]);
      assert.equal(r.seen.dbCalls, 0);
    }
  });

  test('each route asks for its own scope', async () => {
    const routes = [
      ['/api/v1/policy/rules', 'GET', 'policy:read'],
      ['/api/v1/policy/rules/rule:wake.trivial', 'GET', 'policy:read'],
      ['/api/v1/engine/ask', 'POST', 'engine:ask'],
      ['/api/v1/proposals', 'GET', 'rules:propose'],
      ['/api/v1/proposals', 'POST', 'rules:propose'],
      ['/api/v1/proposals/proposal:20261208-abcdefghij', 'GET', 'rules:propose'],
    ];
    for (const [path, method, scope] of routes) {
      const r = await call(path, { method, ...(method === 'POST' ? { body: {} } : {}) }, { check: () => ({ ok: false, reason: 'scope' }) });
      assert.equal(r.seen.checks[0].scope, scope, `${method} ${path}`);
      assert.equal(r.res.status, 403);
    }
  });

  test('token denials map to generic statuses; nothing is read', async () => {
    const cases = { malformed: 401, unknown: 401, revoked: 401, expired: 401, owner: 401, scope: 403, 'rate-limited': 429, error: 503 };
    for (const [reason, status] of Object.entries(cases)) {
      const r = await call('/api/v1/policy/rules', {}, { check: () => ({ ok: false, reason }) });
      assert.equal(r.res.status, status, reason);
      assert.deepEqual(Object.keys(r.body), ['error'], reason);
      assert.deepEqual(r.seen.denied, [{ reason, scope: 'policy:read' }]);
      assert.equal(r.seen.dbCalls, 0);
    }
  });

  test('responses are JSON, not cached, and set no cookie', async () => {
    const r = await call('/api/v1/nothing');
    assert.match(r.res.headers.get('content-type'), /^application\/json/);
    assert.equal(r.res.headers.get('cache-control'), 'no-store');
    assert.equal(r.res.headers.get('set-cookie'), null);
  });
});

describe('api v1: inputs are validated before anything is read', () => {
  test('a body must be JSON (by type), small, and valid against its schema', async () => {
    const post = (body, type) => call('/api/v1/proposals', { method: 'POST', body, type });
    assert.equal((await post('{"op":"update"}', 'text/plain')).res.status, 415);
    assert.equal((await post('{not json', 'application/json')).res.status, 400);
    assert.equal((await post('x'.repeat(MAX_API_BODY + 1), 'application/json')).res.status, 400);
    const good = { op: 'update', collection: 'rules', docId: 'rule:wake.trivial', change: { set: { priority: 640 } }, reason: 'fake reason' };
    for (const bad of [
      { ...good, extra: 1 },
      { ...good, collection: 'migrations' },
      { ...good, op: 'delete' },
      { ...good, change: { $set: { priority: 1 } } },
      { ...good, change: {} },
      { ...good, reason: '' },
      { ...good, reason: 'x'.repeat(1001) },
      { ...good, docId: 'rule:has space' },
      { ...good, base: 'yesterday' },
    ]) {
      const r = await post(bad);
      assert.equal(r.res.status, 400, JSON.stringify(bad).slice(0, 80));
      assert.equal(r.seen.dbCalls, 0);
    }
    const engine = await call('/api/v1/engine/ask', { method: 'POST', body: { action: 'wake', actor: { $ne: 1 } } });
    assert.equal(engine.res.status, 400);
    assert.equal(engine.seen.dbCalls, 0);
  });

  test('queries: only paging (and a status for proposals), no repeats, nothing on single documents', async () => {
    for (const q of ['?limit=0', '?limit=101', '?offset=-1', '?limit=1&limit=2', '?sort=x', '?limit=abc']) {
      const r = await call(`/api/v1/policy/rules${q}`);
      assert.equal(r.res.status, 400, q);
      assert.equal(r.seen.dbCalls, 0);
    }
    assert.equal((await call('/api/v1/proposals?status=maybe')).res.status, 400);
    assert.equal((await call('/api/v1/policy/rules/rule:wake.trivial?x=1')).res.status, 400);
    assert.equal((await call('/api/v1/engine/ask?x=1', { method: 'POST', body: {} })).res.status, 400);
  });

  test('unknown collections and malformed ids are 404', async () => {
    assert.equal((await call('/api/v1/policy/migrations')).res.status, 404);
    assert.equal((await call('/api/v1/policy/ottismanager_proposals')).res.status, 404);
    assert.equal((await call('/api/v1/proposals/not-a-proposal')).res.status, 404);
    assert.equal((await call('/api/v1/policy/rules/no-prefix')).res.status, 404);
  });

  test('a database that does not answer is 503, with no detail', async () => {
    const r = await call('/api/v1/policy/rules', {}, { db: () => Promise.reject(new DbUnavailable()) });
    assert.equal(r.res.status, 503);
    assert.deepEqual(r.body, { error: 'unavailable' });
  });

  test('path segments: decoded, no dot segments, no encoded slash', () => {
    assert.deepEqual(apiSegments('/api/v1/policy/persons/person:%E2%80%A2%E2%80%A2%E2%80%A2001~1a2b3c4d'), ['policy', 'persons', 'person:•••001~1a2b3c4d']);
    assert.equal(apiSegments('/api/v1/policy/../auth'), null);
    assert.equal(apiSegments('/api/v1/policy/a%2Fb'), null);
    assert.equal(apiSegments('/api/v1/policy/%E2'), null);
    assert.equal(apiSegments('/api/auth/sign-in'), null);
  });
});

describe('server rule for /api/v1 (http-guard.ts)', () => {
  const origins = ['http://ottis-panel.localhost:4784'];
  test('only clean API paths count as the API', () => {
    for (const p of ['/api/v1/policy/rules', '/api/v1/proposals?limit=5', '/api/v1/policy/persons/person:%E2%80%A2%E2%80%A2%E2%80%A2001~1a2b3c4d', '/api/v1/engine/ask/']) assert.equal(isApiPath(p), true, p);
    for (const p of ['/api/v1', '/api/v1/', '/api/v1/../auth/sign-in/email', '/api/v1/%2e%2e/auth', '/api/v1/a%2fb', '/api/v1//x', '/api/v1/a\\b', '/api/auth/sign-in/email', '/api/v10/x', '/login']) {
      assert.equal(isApiPath(p), false, p);
    }
  });

  test('a POST without Origin is fine on the API only; a foreign Origin never is', () => {
    assert.equal(postOriginAllowed('/api/v1/proposals', undefined, origins), true);
    assert.equal(postOriginAllowed('/api/v1/proposals', 'http://evil.localhost:4784', origins), false);
    assert.equal(postOriginAllowed('/api/v1/proposals', 'null', origins), false);
    assert.equal(postOriginAllowed('/api/v1/proposals', origins[0], origins), true);
    assert.equal(postOriginAllowed('/api/auth/sign-in/email', undefined, origins), false);
    assert.equal(postOriginAllowed('/api/v1/../auth/sign-in/email', undefined, origins), false);
    assert.equal(postOriginAllowed('/proposals/new', undefined, origins), false);
  });
});

describe('proposal schemas (validate.ts)', () => {
  const good = { op: 'create', collection: 'rules', docId: 'rule:wake.fake-new', change: { doc: { action: 'wake' } }, reason: 'fake reason' };
  test('a proposal: the fields of section 6, nothing more; the inner change is the core’s to check', () => {
    assert.equal(isValid('proposalCreate', good), true);
    assert.equal(isValid('proposalCreate', { ...good, op: 'update', change: { set: { a: 1 }, unset: ['b'] }, base: '2026-12-04T05:00:00.000Z' }), true);
    assert.equal(isValid('proposalCreate', { ...good, base: null }), true);
    assert.equal(isValid('proposalCreate', { ...good, docId: 'person:•••001~1a2b3c4d' }), true);
    assert.equal(isValid('proposalCreate', { ...good, docId: 'rule:$where' }), false);
    assert.equal(isValid('proposalCreate', { ...good, change: { doc: {}, set: {}, unset: [] } }), false);
    assert.equal(isValid('proposalCreate', { ...good, status: 'approved' }), false);
    assert.equal(isValid('proposalCreate', { ...good, by: { kind: 'user' } }), false);
  });

  test('proposal ids', () => {
    assert.equal(isValid('proposalId', { id: 'proposal:20261208-abcdefghij' }), true);
    for (const id of ['proposal:20261208-ABCDEFGHIJ', 'proposal:2026120-abcdefghij', 'rule:x', { $ne: 1 }]) assert.equal(isValid('proposalId', { id }), false, JSON.stringify(id));
  });
});

describe('what leaves the server', () => {
  const excluded = new Set(['person:excluded-1']);
  test('a token sees an excluded person by id only, the chat of one without its name or guidance, a relay without its content', () => {
    assert.deepEqual(apiDoc('persons', { _id: 'person:excluded-1', name: 'Fake Name', waIds: ['000000000000001@c.us'], excluded: true }, excluded), { _id: 'person:excluded-1', excluded: true });
    const chat = apiDoc('chats', { _id: 'chat:fake-dm', name: 'Fake Name', personId: 'person:excluded-1', guidance: ['fake'], waIds: ['000000000000001@c.us'] }, excluded);
    assert.equal(chat.name, '(excluded person)');
    assert.equal('guidance' in chat, false);
    assert.deepEqual(chat.waIds, ['•••001@c.us']);
    const relay = apiDoc('relays', { _id: 'relay:20261204-001', text: 'fake text', summary: 'fake summary', contentRef: 'x', status: 'open' }, excluded);
    assert.deepEqual(relay, { _id: 'relay:20261204-001', status: 'open' });
    const person = apiDoc('persons', { _id: 'person:fake-friend', phones: ['+00 000 000 0002'], waIds: ['000000000000002@c.us'], excluded: false }, excluded);
    assert.match(person.phones[0], /^\+[0-9]+ ••• ••• 002$/);
  });

  const doc = {
    _id: 'proposal:20261208-abcdefghij',
    at: new Date('2026-12-08T10:00:00Z'),
    expiresAt: new Date('2026-12-15T10:00:00Z'),
    by: { kind: 'token', id: 'u1', role: 'admin', tokenId: 'tok1', tokenKind: 'agent', purpose: 'fake agent' },
    op: 'update',
    collection: 'persons',
    docId: 'person:00000000001',
    base: '2026-12-04T05:00:00.000Z',
    baseDigest: 'a'.repeat(64),
    change: { set: { phones: ['+00 000 000 0002'], name: 'Fake Name', excluded: false } },
    reason: 'call +00 000 000 0003 about it',
    review: { widening: ['excluded'], diff: [{ path: 'excluded' }] },
    status: 'pending',
  };

  test('a proposal view masks numbers and ids, and shows a pending one past its time as expired', () => {
    const v = proposalView(doc, { now: new Date('2026-12-09T00:00:00Z') });
    assert.match(v.docId, /^person:•••001~[0-9a-f]{8}$/);
    assert.match(v.change.set.phones[0], /^\+[0-9]+ ••• ••• 002$/);
    assert.doesNotMatch(v.reason, /0003/);
    assert.equal(v.status, 'pending');
    assert.equal(proposalView(doc, { now: new Date('2026-12-16T00:00:00Z') }).status, 'expired');
    assert.equal('baseDigest' in v, false);
    assert.equal('quota' in v, false);
  });

  test('hidden: every value but booleans', () => {
    // A phone field stays a phone field: its placeholder is masked like one.
    assert.deepEqual(proposalView(doc, { hide: true, now: new Date('2026-12-09T00:00:00Z') }).change, { set: { phones: '•••', name: '(hidden: excluded person)', excluded: false } });
    assert.deepEqual(hideChange({ doc: { _id: 'person:x', name: 'n', excluded: true } }), { doc: { _id: 'person:x', name: '(hidden: excluded person)', excluded: true } });
    assert.deepEqual(
      [...hiddenDocs({ persons: [{ _id: 'person:excluded-1', excluded: true }, { _id: 'person:fake-friend', excluded: false }], chats: [{ _id: 'chat:fake-dm', personId: 'person:excluded-1' }, { _id: 'chat:fake-team' }] })].sort(),
      ['chat:fake-dm', 'person:excluded-1'],
    );
  });

  const TZ = 'America/Bogota';
  test('ids and daily slots, by local day (UTC-5, no daylight saving)', () => {
    assert.match(newProposalId(new Date('2026-12-08T23:59:00Z'), TZ), /^proposal:20261208-[a-z0-9]{10}$/);
    // 02:00 UTC on the 9th is still the 8th in local time.
    assert.match(newProposalId(new Date('2026-12-09T02:00:00Z'), TZ), /^proposal:20261208-[a-z0-9]{10}$/);
    const now = new Date('2026-12-08T10:00:00Z');
    assert.equal(quotaPrefix({ kind: 'token', userId: 'u1', role: 'admin', tokenId: 'tok1', tokenKind: 'agent', purpose: 'p' }, now, TZ), 'token:tok1:2026-12-08');
    assert.equal(quotaPrefix({ kind: 'user', userId: 'u1', role: 'admin' }, now, TZ), 'user:u1:2026-12-08');
    assert.equal(localDay(new Date('2026-12-09T04:59:59.999Z'), TZ), '2026-12-08');
    assert.equal(localDay(new Date('2026-12-09T05:00:00.000Z'), TZ), '2026-12-09');
    assert.equal(localDay(new Date('2027-07-01T04:59:00.000Z'), TZ), '2027-06-30');
  });

  test("before: the stored values an update replaces; absent fields left out; a relay's content never recorded", () => {
    const current = { _id: 'chat:fake-team', guidance: ['Fake old.'], kind: 'group', monitoring: { mode: 'watch' } };
    const change = { set: { guidance: ['Fake new.'], name: 'Fake team' }, unset: ['kind'] };
    const before = beforeOf('chats', current, change);
    assert.deepEqual(before, { guidance: ['Fake old.'], kind: 'group' });
    before.guidance.push('changed later');
    assert.deepEqual(current.guidance, ['Fake old.'], 'a copy, not the stored document');
    assert.deepEqual(beforeOf('chats', null, change), {});
    assert.deepEqual(beforeOf('rules', current, { doc: { action: 'wake' } }), {});
    const relay = { _id: 'relay:20261204-001', status: 'open', text: 'fake text', summary: 'fake summary', contentRef: 'x' };
    assert.deepEqual(beforeOf('relays', relay, { set: { status: 'closed', text: 'y', summary: 'z' }, unset: ['contentRef'] }), { status: 'open' });
  });

  test("a proposal's view never carries before", () => {
    const view = proposalView({ ...doc, before: { phones: ['+00 000 000 0009'], name: 'Fake Old Name' } }, { now: new Date('2026-12-09T00:00:00Z') });
    assert.equal('before' in view, false);
    assert.ok(!JSON.stringify(view).includes('Fake Old Name'));
  });

  test("a relay's content is never shown in a proposal's view", () => {
    const view = proposalView({ ...doc, collection: 'relays', docId: 'relay:20261204-001', change: { set: { status: 'closed', text: 'fake secret text', summary: 'fake summary' } } }, { now: new Date('2026-12-08T10:00:00Z') });
    assert.deepEqual(view.change, { set: { status: 'closed', text: '(not shown)', summary: '(not shown)' } });
    assert.equal(neverShown('relays', 'contentRef'), true);
    assert.equal(neverShown('chats', 'text'), false);
  });
});
