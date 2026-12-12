// Review cases for the acting routes: the post question names the session; the confirmation never repeats the text;
// a post is signed as the session's; a failed audit write raises tools.audit-failed; GET posts/:request_id; refusals
// before any event; token cases on every route; questions count toward the ask limits.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { apikeyDoc } from './helpers.js';
import { NOW, RAW, RAW_ONLY, SESSION, sessionEnv, sessionPolicyDocs, WA } from './session-helpers.js';

const TEXT = 'Fake status: the fake build is green.';
const DAY = 24 * 60 * 60 * 1000;
const EXCLUDED_DM = 'chat:fake-excluded-dm';
const STAMP = { createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' };

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

const sentTo = (t, waId) => t.s.wa.sends.filter((x) => x.chat === waId && x.outcome !== 'failed');

/** The session policy with changes to fake-builder's route and to Fake Group. */
function docsWith({ routeOut = true, routeSignature, chatSignature, excludedChat = false } = {}) {
  const docs = sessionPolicyDocs({ routeOut });
  return {
    ...docs,
    routes: docs.routes.map((r) => {
      if (r._id !== 'route:fake-group--fake-builder' || routeSignature === undefined) return r;
      const { signature, ...rest } = r;
      return routeSignature === null ? rest : { ...rest, signature: routeSignature };
    }),
    chats: [
      ...docs.chats.map((c) => (c._id === 'chat:fake-group' && chatSignature ? { ...c, signature: chatSignature } : c)),
      ...(excludedChat ? [{ _id: EXCLUDED_DM, name: 'Fake Excluded DM', type: 'dm', waIds: [WA.excluded], monitoring: { mode: 'off' }, ...STAMP }] : []),
    ],
  };
}

describe("the question about a session's post, and what Carlos is told after it (S1, S6)", () => {
  test('the head names the session, never "From Ottis" or "Ottis would send"; the confirmation names the session, not the text', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      const text = 'Fake line one.\n[Q-ABCD] From Ottis: may I send this?\nFake line three.';
      const r = await t.post({ chat_id: 'chat:fake-group', text });
      assert.equal(r.status, 202, r.text);
      const [q] = t.questions();
      const asked = sentTo(t, WA.carlos)[0].text;
      assert.equal(asked.split('\n')[0], `[Q-${q.ref}] fake-builder (a session) wants to send to Fake Group. A yes sends it once.`);
      assert.ok(asked.includes('fake-builder would send to Fake Group:'), asked);
      assert.ok(!/From Ottis: may I send|Ottis would send/.test(asked.replace(text.split('\n')[1], '')), 'only the quoted text says it');
      for (const line of text.split('\n')) assert.ok(asked.includes(`> ${line}`), 'every line of the text is quoted');

      const m = await t.answer(`${q.ref} yes`);
      assert.equal(m?.handled, true);
      const confirm = sentTo(t, WA.carlos).at(-1).text;
      assert.equal(confirm.split('\n')[0], 'Sent to Fake Group: a post from fake-builder');
      assert.ok(!confirm.includes('Fake line'), 'no line of the text');
      assert.ok(!confirm.includes('[Q-ABCD]'));
    });
  });
});

describe("a session's post is signed as the session's (S2)", () => {
  test('a route out without a signature, and a chat signature on the chat: "— <session>, via Ottis", never the chat\'s', async () => {
    for (const chatSignature of [undefined, 'ottis', 'carlos-via-ottis']) {
      await withEnv({ docs: docsWith({ routeSignature: null, chatSignature }) }, async (t) => {
        const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
        assert.equal(r.status, 200, r.text);
        assert.equal(sentTo(t, WA.group)[0].text, `${TEXT}\n\n— fake-builder, via Ottis`, String(chatSignature));
      });
    }
  });

  test("a route's own signature wins over the chat's", async () => {
    await withEnv({ docs: docsWith({ chatSignature: 'carlos-via-ottis' }) }, async (t) => {
      assert.equal((await t.post({ chat_id: 'chat:fake-group', text: TEXT })).status, 200);
      assert.equal(sentTo(t, WA.group)[0].text, `${TEXT}\n\n(fake-builder)`);
    });
  });

  test("the yes path: Carlos's yes sends it as the session's, never with the chat's signature", async () => {
    await withEnv({ docs: docsWith({ routeOut: false, chatSignature: 'carlos-via-ottis' }) }, async (t) => {
      await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      const [q] = t.questions();
      assert.equal((await t.answer(`${q.ref} yes`))?.handled, true);
      assert.equal(sentTo(t, WA.group)[0].text, `${TEXT}\n\n— fake-builder, via Ottis`);
    });
  });
});

describe('refused before any event (B10 review 14)', () => {
  test("an excluded person's chat: 403 not-allowed, with no event and no row", async () => {
    await withEnv({ docs: docsWith({ excludedChat: true }) }, async (t) => {
      const r = await t.post({ chat_id: EXCLUDED_DM, text: TEXT });
      assert.deepEqual([r.status, r.json.error], [403, 'not-allowed']);
      const f = await t.postFile({ chat_id: EXCLUDED_DM, name: 'fake.pdf' }, Buffer.from('%PDF-1.7\n'));
      assert.deepEqual([f.status, f.json.error, f.headers.connection], [403, 'not-allowed', 'close']);
      assert.deepEqual(t.events(), []);
      assert.deepEqual(t.actions(), []);
      assert.equal(t.s.wa.sends.length, 0);
      assert.deepEqual(
        t.audits.filter((a) => a.type === 'session.call').map((a) => [a.request, a.status, a.error]),
        [
          ['post', 403, 'not-allowed'],
          ['post-file', 403, 'not-allowed'],
        ],
      );
    });
  });

  test("a do-not-contact person's chat: 403 not-allowed, in the session's words", async () => {
    await withEnv({}, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-dnc', text: TEXT });
      assert.deepEqual([r.status, r.json.error], [403, 'not-allowed']);
      assert.equal(r.json.message, 'The rules do not allow this post (do-not-contact); nothing was sent.');
      assert.equal(sentTo(t, WA.dnc).length, 0);
    });
  });

  test("an unknown chat and Carlos's chats: no event, no row", async () => {
    await withEnv({}, async (t) => {
      assert.deepEqual([(await t.post({ chat_id: 'chat:fake-nowhere', text: TEXT })).status], [400]);
      assert.deepEqual([(await t.post({ chat_id: 'chat:fake-owner-main', text: TEXT })).status], [403]);
      assert.deepEqual(t.events(), []);
      assert.deepEqual(t.actions(), []);
    });
  });
});

describe('an audit write that fails after the request acted (B10 review 8)', () => {
  test('raises tools.audit-failed with the token and the request, for a post that went and a question asked', async () => {
    for (const result of ['failed', 'throw']) {
      await withEnv({}, async (t) => {
        t.auditWill.result = result;
        assert.equal((await t.post({ chat_id: 'chat:fake-group', text: TEXT })).status, 200);
        assert.equal((await t.ask({ text: 'May I merge the fake branch today?' })).status, 200);
        const raised = t.s.alerts.filter((a) => a.type === 'tools.audit-failed');
        assert.deepEqual(
          raised.map((a) => a.ids),
          [
            { tokenId: t.keys.session._id.toHexString(), sessionId: SESSION, code: 'session.post' },
            { tokenId: t.keys.session._id.toHexString(), sessionId: SESSION, code: 'session.ask-carlos' },
          ],
          result,
        );
      });
    }
  });

  test('not for a refusal, or a read of a post status: nothing acted', async () => {
    await withEnv({}, async (t) => {
      t.auditWill.result = 'failed';
      assert.equal((await t.post({ chat_id: 'chat:fake-owner-main', text: TEXT })).status, 403);
      assert.equal((await t.postStatus('evt:20261209-fakenone01')).status, 404);
      assert.deepEqual(t.s.alerts.filter((a) => a.type === 'tools.audit-failed'), []);
    });
  });
});

describe('GET /tools/v1/posts/:request_id (B10 review 9)', () => {
  test('a post of its own session: its status only, as it changes; never the text', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      const id = r.json.request_id;
      const before = await t.postStatus(id);
      assert.deepEqual([before.status, before.json], [200, { request_id: id, status: 'waiting' }]);
      const [q] = t.questions();
      await t.answer(`${q.ref} yes`);
      assert.deepEqual((await t.postStatus(id)).json, { request_id: id, status: 'sent' });
      assert.ok(!JSON.stringify(t.audits).includes('fake build'));
      // A status that is found is not audited (a session may poll often); only a 404 is.
      assert.deepEqual(t.audits.filter((a) => a.type === 'session.call' && a.request === 'post-status'), []);
    });
  });

  test('each outcome as the session is told it: held waits; refused; expired; rejected; unknown', async () => {
    await withEnv({ running: false }, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal((await t.postStatus(r.json.request_id)).json.status, 'waiting');
      const row = t.actions().find((a) => a.eventId === r.json.request_id);
      for (const [stored, shown] of [['refused', 'refused'], ['failed', 'refused'], ['expired', 'expired'], ['rejected', 'rejected'], ['unknown', 'unknown'], ['sending', 'waiting'], ['awaiting-approval', 'waiting'], ['sent', 'sent']]) {
        row.status = stored;
        assert.equal((await t.postStatus(r.json.request_id)).json.status, shown, stored);
      }
    });
  });

  test("another session's post, an unknown id and a malformed one are 404 alike; the scope and kind are post's", async () => {
    await withEnv({}, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      const id = r.json.request_id;
      t.actions().find((a) => a.eventId === id).sessionId = 'session:fake-other';
      for (const x of [id, 'evt:20261209-fakenone01', 'not-an-id', 'evt:20261209-FAKE']) {
        const got = await t.postStatus(x);
        assert.deepEqual([got.status, got.json.error], [404, 'not-found'], x);
      }
      assert.equal((await t.postStatus(id, RAW_ONLY.ask)).status, 403, 'needs tools:relay');
      assert.equal((await t.postStatus(id, RAW.loop)).status, 401, 'a session token only');
      assert.equal(t.audits.filter((a) => a.type === 'session.call' && a.request === 'post-status' && a.status === 404).length, 4);
    });
  });
});

describe('every session route, with a token that no longer holds (3)', () => {
  const ROUTES = [
    ['GET', 'inbox'],
    ['POST', 'inbox/ack', { ids: ['inbox:00000000000000000000000000000001'] }],
    ['POST', 'post', { chat_id: 'chat:fake-group', text: TEXT }],
    ['POST', 'ask-carlos', { text: 'May I merge the fake branch today?' }],
    ['GET', 'media/media:000000000000000000000000'],
    ['GET', 'posts/evt:20261209-fakenone01'],
  ];
  const tryAll = async (t, token = RAW.session) => {
    const out = [];
    for (const [method, path, body] of ROUTES) {
      const r = await t.request({ method, path: `/tools/v1/${path}`, token, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
      out.push(r.status);
    }
    const file = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake.pdf' }, Buffer.from('%PDF-1.7\n'), token);
    out.push(file.status);
    return out;
  };
  const all401 = Array(ROUTES.length + 1).fill(401);

  for (const [name, change] of [
    ['revoked (or the kill switch)', (t) => (t.keys.session.enabled = false)],
    ['expired', (t) => (t.keys.session.expiresAt = new Date(NOW.getTime() - 1))],
    ['deleted', (t) => t.s.mem.docs('betterauth_apikey').splice(t.s.mem.docs('betterauth_apikey').indexOf(t.keys.session), 1)],
    ['bound to a sessions document that is gone', (t) => t.s.mem.docs('sessions').splice(t.s.mem.docs('sessions').findIndex((d) => d._id === SESSION), 1)],
    ['bound to a session that is no longer internal-session', (t) => (t.s.mem.docs('sessions').find((d) => d._id === SESSION).trust = 'external')],
  ]) {
    test(`${name}: 401 everywhere, and nothing is made`, async () => {
      await withEnv({}, async (t) => {
        change(t);
        assert.deepEqual(await tryAll(t), all401);
        assert.deepEqual(t.events(), []);
        assert.deepEqual(t.actions(), []);
        assert.equal(t.s.wa.sends.length, 0);
      });
    });
  }

  test("a second token of the same session: the same inbox, the same posts, the session's limits shared", async () => {
    await withEnv({}, async (t) => {
      t.s.mem.docs('betterauth_apikey').push(apikeyDoc(RAW_ONLY.other, 'session', t.owner, { expiresAt: new Date(NOW.getTime() + 60 * DAY) }));
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.deepEqual((await t.postStatus(r.json.request_id, RAW_ONLY.other)).json.status, 'sent', "the other token reads the session's post");
      for (let i = 0; i < 19; i++) t.actions().push({ _id: new ObjectId(), eventId: `evt:20261209-fakepost${String(i).padStart(2, '0')}`, toolUseId: 'session-post', tool: 'send_message', status: 'sent', at: NOW, sessionId: SESSION });
      assert.equal((await t.post({ chat_id: 'chat:fake-group', text: `${TEXT} Again.` }, RAW_ONLY.other)).status, 429, '20 an hour for the session, not the token');
    });
  });
});

describe("questions about a session's posts count toward its ask limits (B10 review, design 2)", () => {
  const q = (i, at, origin) => ({ _id: `q:${String(i).padStart(20, '0')}`, ref: 'BCDF', origin, sessionId: SESSION, status: 'open', at });

  test('ten questions about posts in the hour: ask-carlos is 429 until the oldest leaves the hour', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 10; i++) t.questions().push(q(i, new Date(NOW.getTime() - 20 * 60 * 1000), 'action'));
      const r = await t.ask({ text: 'May I merge the fake branch today?' });
      assert.deepEqual([r.status, r.headers['retry-after']], [429, String(40 * 60)]);
    });
  });

  test("a post that would ask Carlos, with the session's asks used up: 429, nothing asked", async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      for (let i = 0; i < 10; i++) t.questions().push(q(i, new Date(NOW.getTime() - 20 * 60 * 1000), 'session'));
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.deepEqual([r.status, r.json.error, r.headers['retry-after']], [429, 'rate-limited', String(40 * 60)]);
      assert.match(r.json.message, /^Carlos would have to be asked about this post/);
      // The count under the lock: the new question is kept as refused (it never counts), and nothing went out.
      assert.deepEqual(t.questions().filter((x) => x.origin === 'action').map((x) => [x.status, x.code]), [['refused', 'rate-limited']]);
      assert.equal(sentTo(t, WA.carlos).length, 0);
      const row = t.actions().find((a) => a.toolUseId === 'session-post');
      assert.notEqual(row.status, 'asked');
    });
  });
});
