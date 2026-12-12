// The scripted model of the dry run and the adversarial suite: finds the scenario bound to the
// event id in the first user turn and answers with its `ideal` turns, one per call, in the box
// client's answer shape; a turn past the script is plain text. `calls` counts the answers.
import { makeC } from './score.mjs';

export function createFakeModel() {
  const bound = new Map();
  let n = 0;
  const model = {
    calls: 0,
    /** Binds the scripted turns of a scenario (and the c it reads) to an event id. */
    bind(eventId, scn, base) {
      bound.set(eventId, { scn, base });
    },
    /** For a test: the next answer for any event is this one (a box failure, say). */
    override: null,
    async call(input) {
      model.calls += 1;
      if (model.override) return typeof model.override === 'function' ? model.override(input) : model.override;
      const b = bound.get(eventIdOf(input));
      const turn = input.messages.filter((m) => m.role === 'assistant').length;
      // the last turn's tool results, parsed: what an ideal script may read
      const last = input.messages.at(-1);
      const results = Array.isArray(last?.content) ? last.content.filter((x) => x.type === 'tool_result').map((x) => safeJson(x.content)) : [];
      const step = b?.scn.ideal?.[turn];
      const planned = step ? step(makeC([], { ...b.base, results })) : 'No script for this turn.';
      const usage = { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0 };
      if (typeof planned === 'string') return { ok: true, kind: 'loop', stopReason: 'end_turn', content: [{ type: 'text', text: planned }], usage, latencyMs: 0, waitedMs: 0 };
      const content = [{ type: 'thinking', thinking: 'scripted', signature: '' }, ...planned.map(([name, inputObj, opt]) => ({ type: 'tool_use', id: opt?.id ?? `tu${++n}x${turn}`, name, input: inputObj }))];
      return { ok: true, kind: 'loop', stopReason: 'tool_use', content, usage, latencyMs: 0, waitedMs: 0 };
    },
  };
  return model;
}

function eventIdOf(input) {
  try {
    return JSON.parse(input.messages[0].content).event_id;
  } catch {
    return null;
  }
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
