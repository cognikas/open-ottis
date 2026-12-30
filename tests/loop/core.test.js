// harness/loop/core.js (docs/phase-2b.md §12), offline: a fake tools client and a fake box. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLoop, MAX_MODEL_CALLS, needsAnswer, NUDGE, runEvent } from '../../harness/loop/core.js';
import { boxFail, CHATTER, EVENT, fakeBox, fakeTools, textTurn, toolTurn, VIEW } from './helpers.js';

const DEFS = [{ name: 'send_message', description: 'fake', input_schema: { type: 'object' } }];
const setup = (box, tools = fakeTools(), over = {}) => {
  const lines = [];
  const deps = { tools, box, definitions: DEFS, system: 'fake system words', log: (e) => lines.push(e), trace: () => 'trace:abcdefabcdef', ...over };
  return { tools, lines, deps, run: (view = VIEW) => runEvent(deps, { eventId: EVENT, view }) };
};
const sends = (id = 'tu1') => toolTurn([id, 'send_message', { chat_id: 'chat:fake-group', text: 'Fake answer.' }]);

describe('the turn: pairing and passing through', () => {
  test('every block of a turn is answered, in order, each with its own id; the assistant content goes back as returned', async () => {
    const first = toolTurn(['aaa1', 'get_history', { chat_id: 'chat:fake-group' }], ['bbb2', 'get_history', { chat_id: 'chat:fake-group', limit: 5 }], ['ccc3', 'no_action', { reason: 'fake' }]);
    const box = fakeBox([first, toolTurn(['ddd4', 'send_message', { chat_id: 'chat:fake-group', text: 'x' }])]);
    const s = setup(box, fakeTools({ run: async (c) => ({ ok: true, isError: c.name === 'get_history' && c.toolUseId === 'bbb2', content: { n: c.toolUseId } }) }));
    const r = await s.run();
    assert.equal(r.modelCalls, 2);
    const second = box.inputs[1].messages;
    assert.deepEqual(second[1], { role: 'assistant', content: first.content }, 'thinking block included, untouched');
    const results = second[2].content;
    assert.deepEqual(results.map((b) => [b.type, b.tool_use_id]), [['tool_result', 'aaa1'], ['tool_result', 'bbb2'], ['tool_result', 'ccc3']]);
    assert.deepEqual(results.map((b) => b.is_error === true), [false, true, false]);
    assert.deepEqual(results.map((b) => JSON.parse(b.content).n), ['aaa1', 'bbb2', 'ccc3']);
    assert.deepEqual(s.tools.calls.map((c) => c.toolUseId), ['aaa1', 'bbb2', 'ccc3', 'ddd4']);
  });

  test('a call to the tools carries the event id, the tool_use id, the name and the input, and nothing else', async () => {
    const s = setup(fakeBox([sends()]));
    await s.run();
    assert.deepEqual(Object.keys(s.tools.calls[0]).sort(), ['eventId', 'input', 'name', 'toolUseId']);
    assert.deepEqual(s.tools.calls[0], { eventId: EVENT, toolUseId: 'tu1', name: 'send_message', input: { chat_id: 'chat:fake-group', text: 'Fake answer.' } });
  });

  test('the box gets the kind loop, the system text, the definitions as served, and the view as the first user turn', async () => {
    const box = fakeBox([sends()]);
    const s = setup(box);
    await s.run();
    const [input] = box.inputs;
    assert.deepEqual([input.kind, input.system, input.tools], ['loop', 'fake system words', DEFS]);
    assert.deepEqual(input.messages[0], { role: 'user', content: JSON.stringify(VIEW) });
    assert.deepEqual(Object.keys(input).sort(), ['kind', 'messages', 'system', 'tools'], 'no thinking, tool_choice or effort from here');
  });

  test('a request that never reached a tool is answered as "nothing was done", never invented', async () => {
    const s = setup(fakeBox([sends(), textTurn()]), fakeTools({ run: async () => ({ ok: false, status: 400 }) }));
    const r = await s.run();
    assert.equal(r.outcome, 'failed');
    const [b] = s.deps.box.inputs[1].messages[2].content;
    assert.deepEqual([b.is_error, JSON.parse(b.content).error], [true, 'unavailable']);
  });

  test('a huge tool result goes back cut, with a marker', async () => {
    const box = fakeBox([toolTurn(['rd1', 'get_history', { chat_id: 'chat:fake-group' }]), toolTurn(['nn2', 'no_action', { reason: 'fake' }])]);
    const s = setup(box, fakeTools({ run: async () => ({ ok: true, isError: false, content: { text: 'x'.repeat(50_000) } }) }));
    await s.run();
    const text = box.inputs[1].messages[2].content[0].content;
    assert.ok(text.length < 21_000 && text.endsWith('[…cut]'));
  });
});

describe('where an event ends', () => {
  test('only successful acts and end calls: one model call, the event closed with what happened', async () => {
    for (const [status, outcome] of [['sent', 'acted'], ['sent_to_panel', 'acted'], ['held', 'held'], ['asked_carlos', 'asked'], ['awaiting_approval', 'asked'], ['unknown', 'acted']]) {
      const s = setup(fakeBox([sends()]), fakeTools({ run: async () => ({ ok: true, isError: false, content: { status } }) }));
      const r = await s.run();
      assert.deepEqual([r.modelCalls, r.outcome, s.tools.closed], [1, outcome, [{ id: EVENT, outcome, code: undefined }]], status);
    }
    const q = setup(fakeBox([toolTurn(['q1', 'ask_carlos', { question: 'Fake?' }])]), fakeTools({ run: async () => ({ ok: true, isError: false, content: { status: 'asked' } }) }));
    assert.equal((await q.run()).outcome, 'asked');
    const n = setup(fakeBox([toolTurn(['n1', 'no_action', { reason: 'fake' }])]));
    assert.equal((await n.run()).outcome, 'no_action');
  });

  test('a read goes back to the model, and so does an error; the second try may succeed', async () => {
    const box = fakeBox([toolTurn(['r1', 'get_history', { chat_id: 'chat:fake-group' }]), sends('s2')]);
    const s = setup(box);
    assert.deepEqual([(await s.run()).modelCalls, s.tools.calls.map((c) => c.name)], [2, ['get_history', 'send_message']]);
    let n = 0;
    const e = setup(fakeBox([sends('e1'), toolTurn(['e2', 'ask_carlos', { question: 'Fake?' }])]), fakeTools({ run: async () => (++n === 1 ? { ok: true, isError: true, content: { error: 'recipient-not-allowed', message: 'fake' } } : { ok: true, isError: false, content: { status: 'asked_carlos' } }) }));
    const r = await e.run();
    assert.deepEqual([r.modelCalls, r.outcome], [2, 'asked']);
  });

  test('every call an error: the model may try again until its 5 calls, then the event fails; cap-reached from a tool ends it at once', async () => {
    const s = setup(fakeBox([sends('a'), sends('b'), sends('c')]), fakeTools({ run: async () => ({ ok: true, isError: true, content: { error: 'not-allowed', message: 'fake' } }) }));
    const r = await s.run();
    assert.deepEqual([r.outcome, r.code, r.modelCalls], ['failed', 'cap-reached', 5]);
    const c = setup(fakeBox([sends('a'), sends('b')]), fakeTools({ run: async () => ({ ok: true, isError: true, content: { error: 'cap-reached', message: 'fake' } }) }));
    assert.deepEqual([(await c.run()).modelCalls, c.tools.closed[0].outcome], [1, 'failed']);
  });

  test('a call with no answer is an unknown outcome: the model is told so, nothing is retried, the event stops', async () => {
    const box = fakeBox([sends('u1'), sends('u2')]);
    const s = setup(box, fakeTools({ run: async () => ({ ok: false, status: 0, unknown: true }) }));
    const r = await s.run();
    assert.deepEqual([r.modelCalls, r.outcome, r.code, s.tools.calls.length], [1, 'failed', 'unknown-outcome', 1]);
    const sent = JSON.stringify(box.inputs.at(-1)?.messages ?? []);
    assert.ok(!/nothing was done/i.test(sent));
  });

  test('after a stop mid-turn, the rest of the parallel blocks are answered but not run', async () => {
    const box = fakeBox([toolTurn(['p1', 'send_message', { chat_id: 'chat:fake-group', text: 'one' }], ['p2', 'send_message', { chat_id: 'chat:fake-group', text: 'two' }])]);
    const s = setup(box, fakeTools({ run: async () => ({ ok: false, status: 0, unknown: true }) }));
    await s.run();
    assert.equal(s.tools.calls.length, 1);
    assert.equal(s.tools.closed.length, 1);
  });

  test('the tools service unreachable stops the event after the turn, without another model call', async () => {
    const s = setup(fakeBox([sends()]), fakeTools({ run: async () => ({ ok: false, status: 0 }) }));
    const r = await s.run();
    assert.deepEqual([r.modelCalls, r.outcome], [1, 'failed']);
  });
});

describe('plain text', () => {
  test('needed an answer: one nudge, then the event goes on; a second plain text fails it as no-answer', async () => {
    const box = fakeBox([textTurn('fake words'), sends()]);
    const s = setup(box);
    const r = await s.run();
    assert.deepEqual([r.modelCalls, r.outcome], [2, 'acted']);
    const last = box.inputs[1].messages.at(-1);
    assert.deepEqual(last, { role: 'user', content: NUDGE });
    const t = setup(fakeBox([textTurn(), textTurn(), sends()]));
    const f = await t.run();
    assert.deepEqual([f.outcome, f.code, f.modelCalls, t.tools.calls.length], ['failed', 'no-answer', 2, 0]);
  });

  test('not needed (chatter nobody addressed to Ottis): no nudge, a quiet no_action with its code', async () => {
    const s = setup(fakeBox([textTurn()]));
    const r = await s.run(CHATTER);
    assert.deepEqual([r.modelCalls, r.outcome, r.code, s.tools.closed], [1, 'no_action', 'plain-text', [{ id: EVENT, outcome: 'no_action', code: 'plain-text' }]]);
  });

  test('text after an action is a goodbye, not a failure', async () => {
    const s = setup(fakeBox([toolTurn(['r1', 'get_history', { chat_id: 'chat:fake-group' }], ['s1', 'send_message', { chat_id: 'chat:fake-group', text: 'x' }]), textTurn()]));
    const r = await s.run();
    assert.deepEqual([r.outcome, r.modelCalls], ['acted', 2]);
  });

  test('what "needed an answer" means: anything but an un-addressed WhatsApp message', () => {
    const wa = (over) => ({ ...CHATTER, ...over });
    assert.equal(needsAnswer(CHATTER), false);
    assert.equal(needsAnswer(VIEW), true);
    assert.equal(needsAnswer(wa({ sender: { name: 'Fake Carlos', in_contacts: true, from_carlos: true } })), true);
    assert.equal(needsAnswer(wa({ answers_question: { ref: 'KTRW' } })), true);
    for (const kind of ['carlos-session', 'session-request', 'reminder', 'schedule']) assert.equal(needsAnswer(wa({ kind })), true, kind);
    assert.equal(needsAnswer(null), true);
  });
});

describe('the caps and the box failing', () => {
  test('5 model calls: the tools refuse the sixth, and the loop settles what happened', async () => {
    const reads = Array.from({ length: 8 }, (_, i) => toolTurn([`rd${i}`, 'get_history', { chat_id: 'chat:fake-group' }]));
    const box = fakeBox(reads);
    const s = setup(box, fakeTools({ cap: MAX_MODEL_CALLS }));
    const r = await s.run();
    assert.deepEqual([box.inputs.length, r.modelCalls, r.outcome, r.code], [5, 5, 'failed', 'cap-reached']);
  });

  test("the loop's own fence holds even if the tools' counter does not", async () => {
    const reads = Array.from({ length: 9 }, (_, i) => toolTurn([`rd${i}`, 'get_history', { chat_id: 'chat:fake-group' }]));
    const box = fakeBox(reads);
    const s = setup(box, fakeTools({ cap: 99 }));
    await s.run();
    assert.equal(box.inputs.length, MAX_MODEL_CALLS);
  });

  test('the event is not ours (no-event at the count): nothing is called, nothing is closed', async () => {
    const tools = fakeTools();
    tools.modelCall = async () => ({ ok: false, code: 'no-event' });
    const box = fakeBox([sends()]);
    const s = setup(box, tools);
    const r = await s.run();
    assert.deepEqual([box.inputs.length, r.outcome, r.closed, tools.closed], [0, 'abandoned', false, []]);
  });

  test('a box failure: one call, no retry, the event closed failed with the box code; box-paused says so', async () => {
    for (const code of ['box-unavailable', 'box-error', 'box-busy', 'max-tokens', 'too-large', 'invalid-request', 'box-paused']) {
      const box = fakeBox([boxFail(code), sends()]);
      const s = setup(box);
      const r = await s.run();
      assert.deepEqual([box.inputs.length, r.outcome, r.code, s.tools.closed], [1, 'failed', code, [{ id: EVENT, outcome: 'failed', code }]], code);
      assert.equal(r.paused, code === 'box-paused');
    }
  });

  test('a box failure after an action keeps what was done', async () => {
    const s = setup(fakeBox([toolTurn(['r1', 'get_history', { chat_id: 'chat:fake-group' }], ['s1', 'send_message', { chat_id: 'chat:fake-group', text: 'x' }]), boxFail('box-unavailable')]));
    assert.equal((await s.run()).outcome, 'acted');
  });

  test('a paused box: next() takes nothing; once it resumes, it takes the event', async () => {
    let paused = true;
    const tools = fakeTools({ queue: [{ eventId: EVENT, view: VIEW }] });
    const loop = createLoop({ tools, box: fakeBox([sends()], { status: () => ({ paused }) }), log: () => {} });
    assert.deepEqual(await loop.next(), { state: 'paused' });
    assert.equal(tools.takes, 0);
    paused = false;
    const r = await loop.next();
    assert.deepEqual([r.state, r.outcome, tools.takes], ['ran', 'acted', 1]);
    assert.deepEqual(await loop.next(), { state: 'idle' });
  });

  test('a system given as a function is asked once per event, so each event gets the latest text', async () => {
    const tools = fakeTools({ queue: [{ eventId: EVENT, view: VIEW }, { eventId: 'evt:20261209-fakeloop002', view: VIEW }] });
    const box = fakeBox([sends(), sends('s2')]);
    let version = 1;
    let asked = 0;
    const loop = createLoop({ tools, box, system: () => (asked += 1, `fake system words ${version}`), log: () => {} });
    assert.equal((await loop.next()).state, 'ran');
    version = 2;
    assert.equal((await loop.next()).state, 'ran');
    assert.deepEqual(box.inputs.map((i) => i.system), ['fake system words 1', 'fake system words 2']);
    assert.equal(asked, 2);
  });
});

describe('the wake log and the definitions', () => {
  test('one line per event: a trace id, ids, counts and outcomes, never text', async () => {
    const s = setup(fakeBox([toolTurn(['r1', 'get_history', { chat_id: 'chat:fake-group' }]), sends('s2')]));
    await s.run();
    assert.equal(s.lines.length, 1);
    const [w] = s.lines;
    assert.deepEqual([w.type, w.trace, w.eventId, w.kind, w.modelCalls, w.outcome, w.closed], ['wake', 'trace:abcdefabcdef', EVENT, 'wa-message', 2, 'acted', true]);
    assert.deepEqual(w.calls, [{ tool: 'get_history', outcome: 'ok' }, { tool: 'send_message', outcome: 'ok' }]);
    const text = JSON.stringify(w);
    for (const secret of ['fake words for the log marker', 'Fake answer', 'fake system words', 'chat:fake-group']) assert.ok(!text.includes(secret), secret);
  });

  test('the ETag is pinned at the first event; a change mid-run halts the loop for good', async () => {
    const tools = fakeTools({ queue: [{ eventId: EVENT, view: VIEW }, { eventId: 'evt:20261209-fakeloop002', view: VIEW }] });
    const loop = createLoop({ tools, box: fakeBox([sends()]), log: () => {} });
    assert.equal((await loop.next()).state, 'ran');
    tools.etag = '"sha256-changed"';
    assert.deepEqual(await loop.next(), { state: 'halted', reason: 'definitions-changed' });
    tools.etag = '"sha256-fake"';
    assert.equal((await loop.next()).state, 'halted', 'it does not resume by itself');
    assert.equal(loop.halted(), 'definitions-changed');
    assert.equal(tools.takes, 1);
  });
});
