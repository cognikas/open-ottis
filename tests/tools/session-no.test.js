// The owner's bare no to the question about a session's post: it ends the post at once, in code, only when matched
// by a quote or the ref; every other no goes where it went before. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { isBareNo } from '../../tools/handlers/questions.ts';
import { createMediaSweep } from '../../tools/session/media.ts';
import { askEnv, ok, partnerEvent } from './ask-helpers.js';
import { FILES, sessionEnv, sessionPolicyDocs, WA } from './session-helpers.js';

const TEXT = 'Fake secret build status.';

async function withEnv(opts, fn) {
  const t = await sessionEnv({ docs: sessionPolicyDocs({ routeOut: false }), ...opts });
  try {
    await fn(t);
  } finally {
    await t.close();
  }
}
const sentTo = (t, waId) => t.s.wa.sends.filter((x) => x.chat === waId && x.outcome !== 'failed');
const toCarlos = (t) => sentTo(t, WA.carlos).map((x) => x.text);
const filesIn = async (dir) => (await readdir(dir)).filter((f) => /^[0-9a-f]{32}$/.test(f));
const row = (t) => t.actions().find((a) => a.toolUseId === 'session-post');

async function posted(t) {
  const r = await t.post({ chat_id: 'chat:fake-group', text: TEXT });
  assert.equal(r.status, 202, r.text);
  return { q: t.questions()[0], requestId: r.json.request_id };
}

describe('isBareNo', () => {
  test('no, n, nope, nah and 0, with case and the punctuation around them ignored', () => {
    for (const y of ['no', 'No.', ' NO! ', 'n', 'N', 'nope', 'Nah', '0', '¿no?', '"no"']) assert.equal(isBareNo(y), true, y);
    for (const n of ['no gracias', 'no thanks', 'yes', 'nope, later', '00', 'nonono', '', 'not now']) assert.equal(isBareNo(n), false, n);
  });
});

describe("a bare no to a session's post", () => {
  test('by a quote: the post is rejected, nothing is sent, he is told without its words, and it is audited', async () => {
    await withEnv({}, async (t) => {
      const { q, requestId } = await posted(t);
      const m = await t.answer('no', { quote: q.sentKeys[0] });
      assert.deepEqual([m.questionId, m.handled], [q._id, true]);
      assert.equal(sentTo(t, WA.group).length, 0);
      assert.equal(row(t).status, 'rejected');
      assert.equal((await t.postStatus(requestId)).json.status, 'rejected');
      const told = toCarlos(t).at(-1);
      assert.equal(told, 'Not sent: the post from fake-builder to Fake Group.');
      assert.ok(!told.includes('secret'));
      const [entry] = t.audits.filter((a) => a.type === 'action.rejected');
      assert.deepEqual([entry.by, entry.refId, entry.actor.trust, entry.toolUseId], ['question', q._id, 'carlos-whatsapp', 'session-post']);
      assert.equal(entry.answerEventId, t.events().at(-1)._id);
    });
  });

  test('by its ref: "REF no" and "[Q-REF] Nope." reject it', async () => {
    for (const make of [(r) => `${r} no`, (r) => `[Q-${r}] Nope.`]) {
      await withEnv({}, async (t) => {
        const { q } = await posted(t);
        assert.equal((await t.answer(make(q.ref)))?.handled, true);
        assert.equal(row(t).status, 'rejected', make(q.ref));
        assert.equal(sentTo(t, WA.group).length, 0);
      });
    }
  });

  test('by rule 3 (his next message): it goes to the loop as before; the post keeps waiting', async () => {
    await withEnv({}, async (t) => {
      await posted(t);
      const m = await t.answer('no');
      assert.deepEqual([m.handled, m.answersQuestion.matched_by], [false, 'next-message']);
      assert.equal(row(t).status, 'asked');
      assert.equal(t.audits.filter((a) => a.type === 'action.rejected').length, 0);
    });
  });

  test('a second no, and a no after a yes, are answered by status; a yes after a no is told it was cancelled', async () => {
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      await t.answer(`${q.ref} no`);
      const n0 = t.s.wa.sends.length;
      assert.equal((await t.answer(`${q.ref} no`)).handled, true);
      assert.equal(toCarlos(t).at(-1), 'Cancelled: nothing was sent to Fake Group.');
      await t.answer(`${q.ref} yes`);
      assert.equal(toCarlos(t).at(-1), 'Cancelled: nothing was sent to Fake Group.');
      assert.equal(sentTo(t, WA.group).length, 0);
      assert.ok(t.s.wa.sends.length > n0);
      assert.equal(t.audits.filter((a) => a.type === 'action.rejected').length, 1);
    });
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      await t.answer(`${q.ref} yes`);
      assert.equal(sentTo(t, WA.group).length, 1);
      await t.answer(`${q.ref} no`);
      assert.equal(toCarlos(t).at(-1), `Already done: Q-${q.ref} was answered.`);
      assert.equal(row(t).status, 'sent');
      assert.equal(t.audits.filter((a) => a.type === 'action.rejected').length, 0);
    });
  });

  test('a yes and a no racing: exactly one effect', async () => {
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      await Promise.all([t.answer(`${q.ref} yes`), t.answer(`${q.ref} no`, { from: WA.carlos2 })]);
      const sent = sentTo(t, WA.group).length;
      const rejected = t.audits.filter((a) => a.type === 'action.rejected').length;
      assert.equal(sent + rejected, 1, `sent ${sent}, rejected ${rejected}`);
      assert.equal(row(t).status, sent ? 'sent' : 'rejected');
    });
  });

  test('two intakes of one no (also at once): one rejection, one confirmation, one audit entry', async () => {
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      const a = t.answer(`${q.ref} no`);
      await Promise.all([a, a.again()]);
      await a.again();
      assert.equal(t.audits.filter((x) => x.type === 'action.rejected').length, 1);
      assert.equal(toCarlos(t).filter((x) => x.startsWith('Not sent:')).length, 1);
      assert.equal(toCarlos(t).filter((x) => x.startsWith('Cancelled:')).length, 0);
    });
  });

  test('a failure after the status update: the same event again finishes it, once', async () => {
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      const real = t.db.collection;
      let failed = false;
      t.db.collection = (name) => {
        const c = real(name);
        if (name !== 'ottistools_actions') return c;
        return {
          ...c,
          updateOne: async (f, u, ...r) => {
            if (!failed && u?.$set?.['steps.acted']) {
              failed = true;
              throw new Error('fake crash');
            }
            return c.updateOne(f, u, ...r);
          },
        };
      };
      const a = t.answer(`${q.ref} no`);
      await assert.rejects(a, /fake crash/);
      t.db.collection = real;
      assert.equal(row(t).status, 'rejected');
      assert.equal(t.audits.filter((x) => x.type === 'action.rejected').length, 0);
      assert.equal((await a.again()).handled, true);
      assert.equal(t.audits.filter((x) => x.type === 'action.rejected').length, 1);
      assert.equal(toCarlos(t).filter((x) => x === 'Not sent: the post from fake-builder to Fake Group.').length, 1);
      await a.again();
      assert.equal(toCarlos(t).filter((x) => x.startsWith('Not sent:')).length, 1);
      assert.equal(t.audits.filter((x) => x.type === 'action.rejected').length, 1);
    });
  });

  test("a rejected post-file's upload is swept", async () => {
    await withEnv({}, async (t) => {
      const r = await t.postFile({ chat_id: 'chat:fake-group', name: 'fake plan.pdf' }, FILES.pdf);
      assert.equal(r.status, 202, r.text);
      assert.equal((await filesIn(t.mediaDir)).length, 1);
      const q = t.questions()[0];
      await t.answer(`${q.ref} no`);
      assert.equal(row(t).status, 'rejected');
      assert.equal(sentTo(t, WA.group).length, 0);
      const sweep = createMediaSweep({ dir: t.mediaDir, db: () => t.db, now: () => t.s.clock.now });
      assert.equal(await sweep.runOnce(), 1);
      assert.deepEqual(await filesIn(t.mediaDir), []);
    });
  });

  test('with Ottis stopped it still rejects, and he is told in the talk thread', async () => {
    await withEnv({}, async (t) => {
      const { q } = await posted(t);
      t.s.mem.docs('ottistools_state')[0].running = false;
      assert.equal((await t.answer(`${q.ref} no`)).handled, true);
      assert.equal(row(t).status, 'rejected');
      const talk = t.s.mem.docs('ottistools_talk') ?? [];
      assert.ok(JSON.stringify(talk).includes('Not sent: the post from fake-builder to Fake Group.'), JSON.stringify(talk));
    });
  });

  test("a session's own question: his no is passed to the session as before", async () => {
    await withEnv({}, async (t) => {
      const r = await t.ask({ text: 'May I use the fake database?' });
      assert.equal(r.status, 200, r.text);
      const q = t.questions()[0];
      const m = await t.answer(`${q.ref} no`);
      assert.equal(m.handled, true);
      assert.deepEqual(t.items().map((i) => [i.kind, i.text]), [['reply', `${q.ref} no`]]);
      assert.equal(t.audits.filter((a) => a.type === 'action.rejected').length, 0);
    });
  });
});

describe('a no to a code-built question that is not a session post', () => {
  test("a send of Ottis's own: it goes to the loop, linked to the question; the action keeps waiting", async () => {
    const s = askEnv();
    const ev = partnerEvent(s, { addressed: false });
    const out = await s.call('send_message', { chat_id: 'chat:fake-group', text: 'I will check the fake invoice.' }, ev, { toolUseId: 'toolu_q1' });
    const q = s.questions().find((x) => x._id === ok(out).question_id);
    const m = await s.answer(`${q.ref} no`).match();
    assert.deepEqual([m.handled, m.answersQuestion.matched_by], [false, 'ref']);
    assert.equal(s.actionOf(ev.id, 'toolu_q1').status, 'asked');
  });
});
