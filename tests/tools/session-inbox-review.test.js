// Inbox review cases: items the inbox cannot show are never read (no endless empty page); a long poll's token is
// checked again while it waits; a relay's time in an Etc/GMT zone is shown.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { itemShown } from '../../tools/session/inbox.ts';
import { HOST } from './helpers.js';
import { item, NOW, RAW, sessionEnv } from './session-helpers.js';

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

/** A long poll: its answer. */
function openPoll(port, wait, token = RAW.session) {
  return new Promise((resolve) => {
    const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: `/tools/v1/inbox?wait=${wait}`, headers: { host: HOST, authorization: `Bearer ${token}` }, setHost: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString('utf8') || 'null') }));
    });
    req.on('error', () => resolve({ status: 'dropped' }));
    req.end();
  });
}

const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
};

describe('items the inbox cannot show never fill a page (B10 review 15)', () => {
  test('25 of them at the head: the item after them is read, and more is false', async () => {
    await withEnv({}, async (t) => {
      const bad = [{ text: null }, { text: 42 }, { at: '2026-12-09T15:00:00.000Z' }, { from: { kind: 'stranger' } }, { from: null }, { _id: 'inbox:not-an-id' }];
      for (let i = 0; i < 25; i++) t.items().push(Object.assign(item({ at: new Date(NOW.getTime() - (60 - i) * 1000) }), bad[i % bad.length]));
      const good = item({ at: new Date(NOW.getTime() - 1000), text: 'The one fake item to show.' });
      t.items().push(good);
      for (const d of t.items().slice(0, 25)) assert.equal(itemShown(d), null, 'none of them can be shown');
      const page = await t.inbox();
      assert.deepEqual([page.json.items.map((i) => i.text), page.json.more], [['The one fake item to show.'], false]);
      assert.equal((await t.ack([good._id])).json.acked, 1);
      assert.deepEqual((await t.inbox()).json, { items: [], more: false }, 'never an empty page that says more wait');
    });
  });

  test('with more than a page to show, more is true only while showable ones wait', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 10; i++) t.items().push(Object.assign(item({ at: new Date(NOW.getTime() - (90 - i) * 1000) }), { text: null }));
      for (let i = 0; i < 21; i++) t.items().push(item({ at: new Date(NOW.getTime() - (60 - i) * 1000) }));
      const first = await t.inbox();
      assert.deepEqual([first.json.items.length, first.json.more], [20, true]);
      await t.ack(first.json.items.map((i) => i.id));
      const second = await t.inbox();
      assert.deepEqual([second.json.items.length, second.json.more], [1, false]);
    });
  });
});

describe("a long poll's token, checked again (B10 review 16)", () => {
  test('revoked while it waits: 401 within the recheck interval', async () => {
    await withEnv({ recheckMs: 60 }, async (t) => {
      const poll = openPoll(t.port, 10);
      await until(() => t.api.openReads() === 1);
      const start = Date.now();
      t.keys.session.enabled = false;
      const r = await poll;
      assert.deepEqual([r.status, r.json.error], [401, 'unauthorized']);
      assert.ok(Date.now() - start < 2000, 'not at the end of its wait');
    });
  });

  test('an item that comes after the token was revoked is never handed out, however soon it comes', async () => {
    await withEnv({ recheckMs: 60_000 }, async (t) => {
      const poll = openPoll(t.port, 5);
      await until(() => t.api.openReads() === 1);
      await new Promise((r) => setTimeout(r, 50)); // it has waited
      t.keys.session.enabled = false;
      t.items().push(item({ text: 'Fake news for a revoked token.' }));
      const r = await poll;
      assert.equal(r.status, 401);
      assert.ok(!JSON.stringify(r.json).includes('revoked token'));
    });
  });

  test('expired, or its session gone, while it waits: 401; a live token still gets its item', async () => {
    for (const change of [(t) => (t.keys.session.expiresAt = new Date(NOW.getTime() - 1)), (t) => t.s.mem.docs('sessions').splice(t.s.mem.docs('sessions').findIndex((d) => d._id === 'session:fake-builder'), 1)]) {
      await withEnv({ recheckMs: 60 }, async (t) => {
        const poll = openPoll(t.port, 10);
        await until(() => t.api.openReads() === 1);
        change(t);
        assert.equal((await poll).status, 401);
      });
    }
    await withEnv({ recheckMs: 60 }, async (t) => {
      const poll = openPoll(t.port, 10);
      await until(() => t.api.openReads() === 1);
      await new Promise((r) => setTimeout(r, 150)); // past a recheck or two
      t.items().push(item({ text: 'Fake news for a live token.' }));
      const r = await poll;
      assert.deepEqual([r.status, r.json.items.map((i) => i.text)], [200, ['Fake news for a live token.']]);
    });
  });

  test('the rechecks do not count toward the token’s 30 a minute', async () => {
    await withEnv({ recheckMs: 20 }, async (t) => {
      const before = t.audits.filter((a) => a.type === 'token.use').length;
      const r = await openPoll(t.port, 1);
      assert.equal(r.status, 200);
      assert.equal(t.audits.filter((a) => a.type === 'token.use').length - before, 1, 'only the request itself');
    });
  });
});

describe('the time of a relay (B10 review 18)', () => {
  test('a time with the weekday (time_local) and one without (stored earlier) are both shown', async () => {
    await withEnv({}, async (t) => {
      t.items().push(item({ time: '2026-12-09 Wed 10:00 Bogota' }), item({ time: '2026-12-09 10:00 Bogota' }), item({ time: '2026-12-09 Xyz 10:00 Bogota' }));
      const page = await t.inbox();
      assert.deepEqual(page.json.items.map((i) => i.time), ['2026-12-09 Wed 10:00 Bogota', '2026-12-09 10:00 Bogota', null]);
    });
  });

  test('a time in an Etc/GMT zone is shown; one of another shape is null', async () => {
    await withEnv({}, async (t) => {
      t.items().push(item({ time: '2026-12-09 10:00 GMT+5' }), item({ time: '2026-12-09 10:00 GMT-12' }), item({ time: '2026-12-09 10:00 <b>Bogota</b>' }));
      const page = await t.inbox();
      assert.deepEqual(page.json.items.map((i) => i.time), ['2026-12-09 10:00 GMT+5', '2026-12-09 10:00 GMT-12', null]);
    });
  });
});
