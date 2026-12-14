// Fakes for the loop core's tests: a tools client and a box caller that follow a script, and
// builders for model answers. Offline, fake data only.

export const EVENT = 'evt:20261209-fakeloop001';

/** A tools client over a function: `calls` and `closed` (the done calls) are recorded; `modelCalls` counts the endpoint. */
export function fakeTools({ run = async () => ({ ok: true, isError: false, content: { status: 'sent' } }), cap = 5, queue = [], etag = '"sha256-fake"', defs = [{ name: 'no_action', description: 'fake', input_schema: { type: 'object' } }] } = {}) {
  const t = {
    calls: [],
    closed: [],
    modelCalls: 0,
    queue: [...queue],
    etag,
    defs,
    takes: 0,
    async definitions() {
      return { ok: true, tools: t.defs, etag: t.etag };
    },
    async take() {
      t.takes += 1;
      const e = t.queue.shift();
      return e ? { ok: true, empty: false, eventId: e.eventId, view: e.view } : { ok: true, empty: true };
    },
    async modelCall() {
      if (t.modelCalls >= cap) return { ok: false, code: 'cap-reached' };
      t.modelCalls += 1;
      return { ok: true, remaining: cap - t.modelCalls };
    },
    async call(c) {
      t.calls.push(c);
      return run(c);
    },
    async done(id, outcome, code) {
      t.closed.push({ id, outcome, code });
      return { ok: true };
    },
  };
  return t;
}

/** A box caller that answers from a list, one per call; a function answer sees the input. */
export function fakeBox(answers, { status = null } = {}) {
  const b = {
    inputs: [],
    async call(input) {
      b.inputs.push(structuredClone(input));
      const a = answers[Math.min(b.inputs.length - 1, answers.length - 1)];
      return typeof a === 'function' ? a(input) : a;
    },
    ...(status ? { status: async () => status() } : {}),
  };
  return b;
}

const ok = (content, stopReason) => ({ ok: true, kind: 'loop', stopReason, content, usage: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 }, latencyMs: 1, waitedMs: 0 });
export const toolTurn = (...uses) => ok([{ type: 'thinking', thinking: 'fake thought', signature: '' }, ...uses.map(([id, name, input]) => ({ type: 'tool_use', id, name, input }))], 'tool_use');
export const textTurn = (text = 'fake plain words') => ok([{ type: 'text', text }], 'end_turn');
export const boxFail = (code, extra = {}) => ({ ok: false, code, ...extra });

export const VIEW = Object.freeze({
  event_id: EVENT,
  kind: 'wa-message',
  time_local: '2026-12-09 Wed 10:15 Bogota',
  chat: { id: 'chat:fake-group', name: 'Fake Group', type: 'group' },
  sender: { name: 'Fake Partner', in_contacts: true, from_carlos: false },
  addressed: true,
  mentions_carlos: false,
  forwarded: false,
  message: { id: '3EB0AAAABBBB', text: 'Ottis, fake words for the log marker', quoted: null, media: null },
  answers_question: null,
});
export const CHATTER = Object.freeze({ ...VIEW, addressed: false });
