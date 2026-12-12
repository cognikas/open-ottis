// A session's inbox: a token reads only its own session's unread items, of the kinds its scopes allow, oldest first,
// 20 a page, in a closed shape; a long poll waits up to 25 s, at most 2 per token; an ack marks read and keeps the
// item 7 days.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { HOST } from './helpers.js';
import { item, NOW, RAW, RAW_ONLY, SESSION, sessionEnv } from './session-helpers.js';

const DAY = 24 * 60 * 60 * 1000;

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

/** A long poll that can be dropped by the client: its answer (or the error of a dropped one), and abort(). */
function openPoll(port, wait, token = RAW.session) {
  let req;
  const answer = new Promise((resolve) => {
    req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: `/tools/v1/inbox?wait=${wait}`, headers: { host: HOST, authorization: `Bearer ${token}` }, setHost: false }, (res) => {
      const parts = [];
      res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(parts).toString('utf8') || 'null') }));
    });
    req.on('error', () => resolve({ status: 'dropped' }));
    req.end();
  });
  return { answer, abort: () => req.destroy() };
}

const until = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('GET /tools/v1/inbox (6.1, 6.3)', () => {
  test("a token reads only its own session's unread, live items, of the kinds its scopes allow, oldest first", async () => {
    await withEnv({}, async (t) => {
      const relay = item({ at: new Date(NOW.getTime() - 3000) });
      const reply = item({ kind: 'reply', at: new Date(NOW.getTime() - 5000), from: { kind: 'carlos-whatsapp' }, questionId: `q:${'1'.repeat(20)}`, ref: 'KTRW', text: 'Yes, go ahead.', chat: undefined, sender: undefined });
      t.items().push(
        relay,
        reply,
        item({ sessionId: 'session:fake-other', text: 'Not yours.' }),
        item({ readAt: new Date(NOW.getTime() - 1000), text: 'Read already.' }),
        item({ expiresAt: new Date(NOW.getTime() - 1), text: 'Expired.' }),
      );
      const both = await t.inbox();
      assert.equal(both.status, 200);
      assert.deepEqual(
        both.json.items.map((i) => i.id),
        [reply._id, relay._id],
      );
      assert.equal(both.json.more, false);
      assert.deepEqual((await t.inbox('', RAW_ONLY.relay)).json.items.map((i) => i.id), [relay._id]);
      assert.deepEqual((await t.inbox('', RAW_ONLY.ask)).json.items.map((i) => i.id), [reply._id]);
      assert.deepEqual(both.json.items[0], { id: reply._id, kind: 'reply', at: reply.at.toISOString(), from: { kind: 'carlos-whatsapp' }, time: '2026-12-09 09:58 Bogota', text: 'Yes, go ahead.', read: false, question_id: reply.questionId, ref: 'KTRW' });
    });
  });

  test('reading marks the session online (relays to it are delivered, not held)', async () => {
    await withEnv({}, async (t) => {
      assert.equal(t.s.mem.docs('ottistools_ratelimit').find((d) => d._id === `inbox-read:${SESSION}`), undefined);
      await t.inbox();
      assert.equal(+t.s.mem.docs('ottistools_ratelimit').find((d) => d._id === `inbox-read:${SESSION}`).at, +NOW);
    });
  });

  test('20 a page; more says others wait', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 23; i++) t.items().push(item({ at: new Date(NOW.getTime() - (30 - i) * 1000) }));
      const page = await t.inbox();
      assert.equal(page.json.items.length, 20);
      assert.equal(page.json.more, true);
      assert.deepEqual(page.json.items.map((i) => i.at), [...page.json.items.map((i) => i.at)].sort());
    });
  });

  test('the closed shape: names or masked numbers only, never a WhatsApp id or a number; nothing else of the item', async () => {
    await withEnv({}, async (t) => {
      t.items().push(
        item({ sender: { name: '000000000000040@lid' }, chat: { id: '120363000000000001@g.us', name: '000000000000040@lid' }, waId: '000000000000040@lid', eventId: 'evt:20261209-fakeevt001' }),
        item({ sender: { name: '+00 000 000 0040' } }),
        item({ sender: { name: '••• ••• 040' } }),
        item({ from: { kind: 'someone-else' } }),
        item({ media: { id: 'media:0123456789abcdef01234567', mime: 'application/pdf', size: 42, name: 'fake.pdf' } }),
      );
      const { items } = (await t.inbox()).json;
      assert.equal(items.length, 4, 'an item of an unknown origin is not shown');
      assert.deepEqual(items[0].sender, { name: 'Unknown sender' });
      assert.deepEqual(items[0].chat, { id: null, name: 'Unknown chat' });
      assert.deepEqual(items[1].sender, { name: 'Unknown sender' });
      assert.deepEqual(items[2].sender, { name: '••• ••• 040' });
      assert.deepEqual(items[3].media, { id: 'media:0123456789abcdef01234567', kind: 'file', mime: 'application/pdf', size: 42, name: 'fake.pdf' });
      const json = JSON.stringify(items);
      assert.ok(!/\S@\S/.test(json) && !/[0-9]{7,}/.test(json.replaceAll(/(inbox|media):[0-9a-f]+/g, '')), json);
      assert.ok(!json.includes('eventId') && !json.includes('toolUseId') && !json.includes('waId'));
    });
  });

  test('wait is a whole number from 0 to 25, given once; nothing else may be asked', async () => {
    await withEnv({}, async (t) => {
      for (const q of ['?wait=26', '?wait=-1', '?wait=1.5', '?wait=abc', '?wait=', '?wait=1&wait=2', '?wait=01', '?page=2', '?wait=0&x=1']) {
        assert.equal((await t.inbox(q)).status, 400, q);
      }
      assert.equal((await t.inbox('?wait=0')).status, 200);
    });
  });
});

describe('the long poll (6.1)', () => {
  test('waits for an item and answers as soon as one comes', async () => {
    await withEnv({}, async (t) => {
      const poll = openPoll(t.port, 5);
      await until(() => t.api.openReads() === 1);
      const start = Date.now();
      t.items().push(item({ text: 'Fresh fake news.' }));
      const r = await poll.answer;
      assert.equal(r.status, 200);
      assert.deepEqual(r.json.items.map((i) => i.text), ['Fresh fake news.']);
      assert.ok(Date.now() - start < 2000);
      assert.equal(t.api.openReads(), 0);
    });
  });

  test('with nothing to read, answers empty once its wait is over', async () => {
    await withEnv({}, async (t) => {
      const start = Date.now();
      const r = await t.inbox('?wait=1');
      assert.deepEqual([r.status, r.json.items], [200, []]);
      assert.ok(Date.now() - start >= 900);
    });
  });

  test('at most 2 open per token; a dropped client frees its slot at once', async () => {
    await withEnv({}, async (t) => {
      const a = openPoll(t.port, 25);
      const b = openPoll(t.port, 25);
      await until(() => t.api.openReads() === 2);
      const third = await t.inbox('?wait=0');
      assert.equal(third.status, 429);
      assert.equal(third.headers['retry-after'], '1');
      assert.equal((await t.inbox('?wait=0', RAW_ONLY.relay)).status, 200, 'another token has its own two');
      a.abort();
      assert.equal((await a.answer).status, 'dropped');
      await until(() => t.api.openReads() === 1);
      assert.equal((await t.inbox('?wait=0')).status, 200);
      b.abort();
      await until(() => t.api.openReads() === 0);
    });
  });

  test('a stopping service answers every open poll at once', async () => {
    await withEnv({}, async (t) => {
      const a = openPoll(t.port, 25);
      const b = openPoll(t.port, 25, RAW_ONLY.ask);
      await until(() => t.api.openReads() === 2);
      const start = Date.now();
      t.api.stopReads();
      const [ra, rb] = await Promise.all([a.answer, b.answer]);
      assert.deepEqual([ra.status, rb.status], [200, 200]);
      assert.ok(Date.now() - start < 1000);
      assert.equal(t.api.openReads(), 0);
      const later = await t.inbox('?wait=25');
      assert.equal(later.status, 200, 'once stopping, a new poll does not wait');
    });
  });
});

describe('POST /tools/v1/inbox/ack (6.1, 6.3)', () => {
  test("marks the caller's unread items read, kept 7 days from now; others' and other kinds' are not counted", async () => {
    await withEnv({}, async (t) => {
      const mine = item();
      const reply = item({ kind: 'reply', from: { kind: 'carlos-whatsapp' }, chat: undefined, sender: undefined });
      const theirs = item({ sessionId: 'session:fake-other' });
      const read = item({ readAt: new Date(NOW.getTime() - DAY), expiresAt: new Date(NOW.getTime() + DAY) });
      t.items().push(mine, reply, theirs, read);
      const r = await t.ack([mine._id, reply._id, theirs._id, read._id, `inbox:${'f'.repeat(32)}`], RAW_ONLY.relay);
      assert.deepEqual([r.status, r.json], [200, { acked: 1 }]);
      const stored = (id) => t.items().find((i) => i._id === id);
      assert.equal(+stored(mine._id).readAt, +NOW);
      assert.equal(+stored(mine._id).expiresAt, NOW.getTime() + 7 * DAY);
      assert.equal(stored(reply._id).readAt, null, 'a relay-only token cannot ack a reply');
      assert.equal(stored(theirs._id).readAt, null, "never another session's");
      assert.equal(+stored(read._id).expiresAt, NOW.getTime() + DAY, 'a read item keeps its expiry');
      assert.deepEqual((await t.inbox('', RAW_ONLY.relay)).json.items, []);
      assert.equal((await t.ack([reply._id], RAW_ONLY.ask)).json.acked, 1);
    });
  });

  test('at most 20 ids, each an inbox id, none twice', async () => {
    await withEnv({}, async (t) => {
      const ids = Array.from({ length: 21 }, (_, i) => `inbox:${String(i).padStart(32, '0')}`);
      for (const body of [ids, [], ['inbox:xyz'], [ids[0], ids[0]], ['media:0123456789abcdef01234567']]) {
        const r = await t.ack(body);
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 60));
      }
      assert.equal((await t.ack(ids.slice(0, 20))).status, 200);
    });
  });
});
