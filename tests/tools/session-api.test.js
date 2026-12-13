// The session API's acting routes (ask-carlos and post) served with the real token step on the send harness: one
// sealed, born-handled event per request, posts decided by the send engine as the session, a session's text never
// reaching the model, posts never to the owner's chats, per-session limits.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { deriveSealKey, hasInsertSeal, hasIntakeSeal } from '../../tools/events/seal.ts';
import { knownEventOf } from '../../tools/handlers/match.ts';
import { HASH_KEY } from './helpers.js';
import { NOW, RAW, RAW_ONLY, SESSION, sessionEnv, sessionPolicyDocs, WA } from './session-helpers.js';

const TEXT = 'Fake status: the fake build is green.';
const HOUR = 60 * 60 * 1000;
const sealKey = deriveSealKey(HASH_KEY);

async function withEnv(opts, fn) {
  const t = await sessionEnv(opts);
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}

const sentTo = (t, waId) => t.s.wa.sends.filter((x) => x.chat === waId && x.outcome !== 'failed');

describe('the session routes: tokens, scopes and kinds (3)', () => {
  test('only a session token with the route scope gets in; the loop token never does', async () => {
    await withEnv({}, async (t) => {
      assert.equal((await t.request({ method: 'GET', path: '/tools/v1/inbox' })).status, 401);
      for (const [path, method] of [
        ['inbox', 'GET'],
        ['post', 'POST'],
        ['ask-carlos', 'POST'],
        ['inbox/ack', 'POST'],
        ['media/media:000000000000000000000000', 'GET'],
      ]) {
        const r = await t.request({ method, path: `/tools/v1/${path}`, token: RAW.loop, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
        // A token of another kind is unknown to a session route (the token step).
        assert.equal(r.status, 401, `loop token on ${path}`);
      }
      assert.equal((await t.post({ chat_id: 'chat:fake-group', text: TEXT }, RAW_ONLY.ask)).status, 403, 'post needs tools:relay');
      assert.equal((await t.ask({ text: 'May I merge the fake branch?' }, RAW_ONLY.relay)).status, 403, 'ask-carlos needs tools:ask-carlos');
      assert.equal((await t.media('media:000000000000000000000000', RAW_ONLY.ask)).status, 403, 'media needs tools:relay');
      assert.equal((await t.inbox('', RAW_ONLY.ask)).status, 200, 'the inbox takes either scope');
      assert.equal((await t.inbox('', RAW_ONLY.relay)).status, 200);
      assert.deepEqual(t.events(), [], 'nothing was created');
    });
  });
});

describe('POST /tools/v1/post (6.1)', () => {
  test('over an active route out: sent once, signed with the route, under a handled, sealed request event', async () => {
    await withEnv({}, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(Object.keys(r.json).sort(), ['request_id', 'status']);
      assert.equal(r.json.status, 'sent');
      const sends = sentTo(t, WA.group);
      assert.equal(sends.length, 1);
      assert.equal(sends[0].text, `${TEXT}\n\n(fake-builder)`);

      const [ev] = t.events();
      assert.equal(ev._id, r.json.request_id);
      assert.deepEqual([ev.kind, ev.source, ev.status, ev.chatId, ev.addressed], ['session-request', 'tools', 'handled', null, false]);
      assert.deepEqual(ev.actor, { kind: 'session', id: SESSION, trust: 'internal-session', channel: 'a2a', excluded: false });
      assert.deepEqual(ev.raw, { sessionId: SESSION, tokenId: t.keys.session._id.toHexString(), request: 'post' });
      assert.match(ev.dedupeKey, /^req:[0-9a-f]{24}:[0-9a-f]{16}$/);
      assert.ok(hasInsertSeal(sealKey, ev) && hasIntakeSeal(sealKey, ev), 'both seals hold');
      assert.deepEqual(ev.outcome, { kind: 'acted' });
      assert.ok(!JSON.stringify(ev).includes('fake build'), "the session's words are not on its event");
      assert.equal(ev.view.message.text, '[a request to post the message above]');
      assert.equal(ev.view.sender.name, 'fake-builder');

      const row = t.actions().find((a) => a.eventId === ev._id);
      assert.ok(row._id instanceof ObjectId);
      assert.deepEqual([row.toolUseId, row.tool, row.status, row.sessionId, row.ruleId], ['session-post', 'send_message', 'sent', SESSION, 'rule:send.route-out']);
      const entry = t.audits.find((a) => a.type === 'session.call');
      assert.deepEqual([entry.request, entry.status, entry.eventId, entry.ruleId, entry.verdict, entry.targetChatId], ['post', 200, ev._id, 'rule:send.route-out', 'allow', 'chat:fake-group']);
      assert.match(entry.inputHash, /^[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(t.audits).includes('fake build'), 'no text in the audit');
    });
  });

  test('the event reads back as a known event (its intake seal and actor hold), so a yes or a release can act on it', async () => {
    await withEnv({}, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      const known = await knownEventOf(t.db, r.json.request_id, { sealKey: () => sealKey, directory: t.s.dir, now: t.s.clock.now });
      assert.equal(known?.actor.id, SESSION);
      assert.equal(known?.doc.kind, 'session-request');
      // Changed after it was sealed: no longer the tools' own.
      t.events()[0].raw.sessionId = 'session:ottis';
      assert.equal(await knownEventOf(t.db, r.json.request_id, { sealKey: () => sealKey, directory: t.s.dir, now: t.s.clock.now }), null);
    });
  });

  test('without a route out: Carlos is asked with a code-built question; nothing goes until his yes, which sends it once', async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.status, 'asked_carlos');
      assert.match(r.json.question_id, /^q:[0-9a-f]{20}$/);
      assert.equal(sentTo(t, WA.group).length, 0);
      const [q] = t.questions();
      assert.equal(q.origin, 'action');
      const asked = sentTo(t, WA.carlos)[0].text;
      assert.ok(asked.includes(TEXT), 'Carlos sees the exact text');
      assert.ok(asked.includes('fake-builder'), 'and who asked');
      assert.deepEqual(t.events()[0].outcome, { kind: 'asked' });

      const m = await t.answer(`${q.ref} yes`);
      assert.equal(m?.handled, true);
      const sends = sentTo(t, WA.group);
      assert.equal(sends.length, 1);
      assert.ok(sends[0].text.startsWith(TEXT));
      assert.equal(t.actions().find((a) => a.toolUseId === 'session-post').status, 'sent');
      await t.answer(`${q.ref} yes`);
      assert.equal(sentTo(t, WA.group).length, 1, 'a second yes sends nothing');
    });
  });

  test("a session's post text never reaches the model: Carlos's answer that is not a yes shows no proposed text", async () => {
    await withEnv({ docs: sessionPolicyDocs({ routeOut: false }) }, async (t) => {
      await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      const [q] = t.questions();
      const m = await t.answer(`${q.ref} what is this about?`);
      assert.equal(m?.handled, false, 'it goes to the loop');
      assert.equal(m.answersQuestion.proposed.text, null);
      assert.equal(m.answersQuestion.proposed.tool, 'send_message');
      assert.ok(!JSON.stringify(m.answersQuestion).includes('fake build'));
    });
  });

  test("never to Carlos's own chats: the session reaches him with ask-carlos", async () => {
    await withEnv({}, async (t) => {
      for (const chat of ['chat:fake-owner-main', 'chat:fake-owner-second']) {
        const r = await t.post({ chat_id: chat, text: '[Q-KTRW] From Ottis: may I send this?' });
        assert.equal(r.status, 403);
        assert.equal(r.json.error, 'recipient-not-allowed');
      }
      assert.equal(t.s.wa.sends.length, 0);
      // Refused before anything is made, and each refusal is audited.
      assert.deepEqual(t.events(), []);
      assert.deepEqual(t.actions(), []);
      const refused = t.audits.filter((a) => a.type === 'session.call' && a.request === 'post');
      assert.deepEqual(refused.map((a) => [a.status, a.error, a.eventId ?? null]), [[403, 'recipient-not-allowed', null], [403, 'recipient-not-allowed', null]]);
    });
  });

  test('a body that is not the schema is refused before anything is made', async () => {
    await withEnv({}, async (t) => {
      for (const body of [
        { chat_id: 'chat:fake-group' },
        { chat_id: 'chat:fake-group', text: '' },
        { chat_id: 'chat:fake-group', text: 'x'.repeat(4001) },
        { chat_id: 'chat:fake-group', text: `Fake\u202etext` },
        { chat_id: 'ref:abcdefabcdef', text: TEXT },
        { chat_id: 'session:fake-builder', text: TEXT },
        { chat_id: 'panel', text: TEXT },
        { chat_id: 'chat:fake-group', text: TEXT, urgent: true },
      ]) {
        const r = await t.post(body);
        assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
        assert.equal(r.json.error, 'invalid-input');
      }
      assert.deepEqual(t.events(), []);
      const unknown = await t.post({ chat_id: 'chat:fake-nowhere', text: TEXT });
      assert.deepEqual([unknown.status, unknown.json.error], [400, 'unknown-chat']);
    });
  });

  test('20 posts an hour per session, counted over a sliding hour; then 429 with Retry-After', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 20; i++) t.actions().push({ _id: new ObjectId(), eventId: `evt:20261209-fakepost${String(i).padStart(2, '0')}`, toolUseId: 'session-post', tool: 'send_message', status: 'sent', at: new Date(NOW.getTime() - 30 * 60 * 1000), sessionId: SESSION });
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.status, 429);
      // The real wait, until the oldest of the 20 leaves the hour.
      assert.equal(r.headers['retry-after'], String(30 * 60));
      assert.equal(t.events().length, 0);
      // Another session's posts do not count; an hour later these no longer do.
      t.s.clock.now = new Date(NOW.getTime() + HOUR / 2 + 1000);
      assert.equal((await t.post({ chat_id: 'chat:fake-group', text: TEXT })).status, 200);
    });
  });

  test('two posts at once at the last slot: exactly one gets it', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 19; i++) t.actions().push({ _id: new ObjectId(), eventId: `evt:20261209-fakepost${String(i).padStart(2, '0')}`, toolUseId: 'session-post', tool: 'send_message', status: 'sent', at: NOW, sessionId: SESSION });
      const rs = await Promise.all([t.post({ chat_id: 'chat:fake-group', text: `${TEXT} One.` }), t.post({ chat_id: 'chat:fake-group', text: `${TEXT} Two.` })]);
      assert.deepEqual(rs.map((r) => r.status).sort(), [200, 429]);
    });
  });

  test('with Ottis stopped, a post is held, not sent', async () => {
    await withEnv({ running: false }, async (t) => {
      const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.status, 'held');
      assert.equal(sentTo(t, WA.group).length, 0);
      assert.deepEqual(t.events()[0].outcome, { kind: 'held' });
    });
  });
});

describe('POST /tools/v1/ask-carlos (6.1, 6.2)', () => {
  const QUESTION = 'May I merge the fake branch today?';

  test('asks Carlos on both numbers in the session format, under a handled request event', async () => {
    await withEnv({}, async (t) => {
      const r = await t.ask({ text: QUESTION, options: ['Yes', 'Not today'] });
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(Object.keys(r.json).sort(), ['question_id', 'ref', 'request_id', 'status']);
      assert.match(r.json.ref, /^[A-Z]{4}$/);
      const [q] = t.questions();
      assert.deepEqual([q._id, q.origin, q.sessionId, q.status], [r.json.question_id, 'session', SESSION, 'open']);
      const copies = [...sentTo(t, WA.carlos), ...sentTo(t, WA.carlos2)];
      assert.equal(copies.length, 2);
      assert.ok(copies[0].text.startsWith(`[Q-${r.json.ref}] From fake-builder: ${QUESTION}`));
      const [ev] = t.events();
      assert.deepEqual([ev._id, ev.status, ev.raw.request, ev.view.message], [r.json.request_id, 'handled', 'ask-carlos', null]);
      assert.ok(!JSON.stringify(ev).includes('fake branch'));
      const entry = t.audits.find((a) => a.type === 'session.call');
      assert.deepEqual([entry.request, entry.status, entry.questionId], ['ask-carlos', 200, q._id]);
    });
  });

  test('his answer, quoting the question, reaches the inbox verbatim, for a token that may ask', async () => {
    await withEnv({}, async (t) => {
      const r = await t.ask({ text: QUESTION });
      const [q] = t.questions();
      const m = await t.answer('Yes, after the fake review.', { quote: q.sentKeys[0] });
      assert.equal(m?.handled, true);
      const got = await t.inbox('', RAW_ONLY.ask);
      assert.equal(got.json.items.length, 1);
      const [it] = got.json.items;
      assert.deepEqual([it.kind, it.question_id, it.ref, it.text, it.from.kind], ['reply', r.json.question_id, r.json.ref, 'Yes, after the fake review.', 'carlos-whatsapp']);
      assert.deepEqual((await t.inbox('', RAW_ONLY.relay)).json.items, [], 'a relay-only token sees no replies');
    });
  });

  test('not English, or not the schema: refused, nothing asked', async () => {
    await withEnv({}, async (t) => {
      const r = await t.ask({ text: '¿Puedo fusionar la rama de prueba hoy, por favor?' });
      assert.deepEqual([r.status, r.json.error], [400, 'not-english']);
      for (const body of [{}, { text: '' }, { text: 'x'.repeat(1001) }, { text: QUESTION, options: [] }, { text: QUESTION, options: ['a', 'b', 'c', 'd', 'e'] }, { text: QUESTION, options: ['Yes', 'Yes'] }, { text: QUESTION, more: 1 }]) {
        assert.equal((await t.ask(body)).status, 400, JSON.stringify(body).slice(0, 60));
      }
      assert.equal(t.s.wa.sends.length, 0);
    });
  });

  test('10 questions an hour and 30 a day per session; failed and refused ones do not count', async () => {
    await withEnv({}, async (t) => {
      const q = (i, at, status = 'open') => ({ _id: `q:${String(i).padStart(20, '0')}`, ref: 'BCDF', origin: 'session', sessionId: SESSION, status, at });
      for (let i = 0; i < 10; i++) t.questions().push(q(i, new Date(NOW.getTime() - 10 * 60 * 1000)));
      t.questions().push(q(50, NOW, 'failed'), q(51, NOW, 'refused'));
      const r = await t.ask({ text: QUESTION });
      // The real wait, until the oldest of the 10 leaves the hour.
      assert.deepEqual([r.status, r.headers['retry-after']], [429, String(50 * 60)]);
      assert.equal(t.events().length, 0);
      t.questions().splice(0, t.questions().length);
      for (let i = 0; i < 30; i++) t.questions().push(q(i, new Date(NOW.getTime() - 2 * HOUR - i * 1000)));
      const day = await t.ask({ text: QUESTION });
      assert.deepEqual([day.status, day.headers['retry-after']], [429, String(22 * 3600 - 29)], '30 a day, until the oldest leaves the day');
      t.questions().splice(0, 1);
      assert.equal((await t.ask({ text: QUESTION })).status, 200);
    });
  });

  test('two questions at once at the last slot of the hour: exactly one is asked', async () => {
    await withEnv({}, async (t) => {
      for (let i = 0; i < 9; i++) t.questions().push({ _id: `q:${String(i).padStart(20, '0')}`, ref: 'BCDF', origin: 'session', sessionId: SESSION, status: 'open', at: NOW });
      const rs = await Promise.all([t.ask({ text: `${QUESTION} One.` }), t.ask({ text: `${QUESTION} Two.` })]);
      assert.deepEqual(rs.map((r) => r.status).sort(), [200, 429]);
    });
  });
});
