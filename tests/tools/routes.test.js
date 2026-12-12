// The route table (tools/app.ts) and the clean stop (tools/lifecycle.ts): routes are declared by
// path pattern, and the table refuses a duplicate name or two routes of one method that could
// match the same path; a route without a body refuses any; a stop waits for the calls in flight.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { compilePath, routeTable, segmentsOf } from '../../tools/app.ts';
import { stopServer, trackInFlight } from '../../tools/lifecycle.ts';
import { RAW, startApp } from './helpers.js';

const route = (name, method, path, extra = {}) => ({ name, method, path, kind: 'loop', scope: 'tools:loop', body: method === 'GET' ? 'none' : 'json', handle: async ({ res }) => res.end('{}'), ...extra });

describe('the route table', () => {
  test('a duplicate name is refused when the table is built', () => {
    assert.throws(() => routeTable([route('a', 'GET', 'x'), route('a', 'POST', 'y')]), /name is taken/);
  });

  test('two routes of one method that could match one path are refused; methods and shapes that differ are not', () => {
    for (const [p, q] of [
      ['x', 'x'],
      ['events/:id', 'events/:eventId'],
      ['events/:id', 'events/take'],
      [':a/lease', 'events/:b'],
    ]) {
      assert.throws(() => routeTable([route('a', 'POST', p), route('b', 'POST', q)]), /overlaps route a/, `${p} and ${q}`);
    }
    for (const [p, q] of [
      ['events/:id', 'events/:id/lease'],
      ['events/take', 'events/next'],
      ['inbox', 'inbox/:id'],
    ]) {
      assert.equal(routeTable([route('a', 'POST', p), route('b', 'POST', q)]).length, 2, `${p} and ${q}`);
    }
    assert.equal(routeTable([route('a', 'GET', 'inbox'), route('b', 'POST', 'inbox')]).length, 2, 'one path, two methods');
  });

  test('path patterns: literal and :param segments only', () => {
    assert.deepEqual(compilePath('events/:eventId/lease'), [{ literal: 'events' }, { param: 'eventId' }, { literal: 'lease' }]);
    for (const bad of ['', '/x', 'x/', 'x//y', 'X', 'a b', ':', ':1a', 'a/:id/:id', '..', 'a/../b', '*']) assert.throws(() => compilePath(bad), TypeError, JSON.stringify(bad));
  });

  test("the service's own routes cannot be shadowed by a later one", async () => {
    await assert.rejects(startApp({ routes: [route('defs2', 'GET', 'definitions')] }), /overlaps route definitions/);
    await assert.rejects(startApp({ routes: [route('call', 'GET', 'other')] }), /name is taken/);
  });

  test('a param route gets its decoded segment; a segment that does not decode is not found', async () => {
    let seen;
    const t = await startApp({ routes: [route('lease', 'POST', 'events/:eventId/lease', { body: 'none', handle: async ({ res, params }) => ((seen = params), res.end('{}')) })] });
    try {
      assert.equal((await t.request({ method: 'POST', path: '/tools/v1/events/evt:20261209-fakeevt001/lease', token: RAW.loop })).status, 200);
      assert.deepEqual(seen, { eventId: 'evt:20261209-fakeevt001' });
      assert.equal((await t.request({ method: 'POST', path: '/tools/v1/events/%E0%A4%A/lease', token: RAW.loop })).status, 404);
      assert.equal(segmentsOf('/tools/v1/events/%zz'), null);
      assert.deepEqual(segmentsOf('/tools/v1/definitions/'), ['definitions']);
    } finally {
      await t.close();
    }
  });

  test('a route that takes no body refuses one, declared or chunked', async () => {
    const t = await startApp({ routes: [route('lease', 'POST', 'events/:eventId/lease', { body: 'none' })] });
    try {
      const path = '/tools/v1/events/evt:20261209-fakeevt001/lease';
      assert.equal((await t.request({ method: 'POST', path, token: RAW.loop })).status, 200);
      assert.equal((await t.request({ method: 'POST', path, token: RAW.loop, chunks: ['{}'] })).status, 400, 'chunked');
      assert.equal((await t.request({ method: 'POST', path, token: RAW.loop, body: '{}' })).status, 400, 'declared');
    } finally {
      await t.close();
    }
  });
});

describe('a clean stop', () => {
  async function serverWith(handler) {
    const server = createServer(handler);
    const inFlight = trackInFlight(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, inFlight, port: server.address().port };
  }
  const get = (port) =>
    new Promise((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
        res.on('error', () => resolve({ status: 'cut' }));
      });
      req.on('error', () => resolve({ status: 'cut' }));
      req.end();
    });

  test('waits for a call in flight to finish, then closes', async () => {
    let release;
    const { server, inFlight, port } = await serverWith((req, res) => {
      release = () => res.end('done');
    });
    const answer = get(port);
    while (inFlight.count() === 0) await new Promise((r) => setTimeout(r, 5));
    const stopped = stopServer(server, inFlight, 5_000);
    let done = false;
    void stopped.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(done, false, 'still waiting for the call');
    release();
    assert.deepEqual(await answer, { status: 200, body: 'done' });
    assert.deepEqual(await stopped, { cut: 0 });
    assert.equal(server.listening, false);
  });

  test('cuts what is still running after the wait', async () => {
    const { server, inFlight, port } = await serverWith(() => undefined);
    const answer = get(port);
    while (inFlight.count() === 0) await new Promise((r) => setTimeout(r, 5));
    const started = Date.now();
    assert.deepEqual(await stopServer(server, inFlight, 100), { cut: 1 });
    assert.ok(Date.now() - started < 2_000);
    assert.equal((await answer).status, 'cut');
  });

  test('with nothing in flight it stops at once', async () => {
    const { server, inFlight } = await serverWith((req, res) => res.end());
    assert.deepEqual(await stopServer(server, inFlight, 5_000), { cut: 0 });
  });
});
