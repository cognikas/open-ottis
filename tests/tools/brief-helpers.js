// Shared by brief-*.test.js: the send harness with the brief and catch_up handlers, a scripted box client, message
// seeding and box-answer pieces. Not a test file. Fake data only.
import { auditActor } from '../../tools/events/actor.ts';
import { summaryHandlers } from '../../tools/handlers/summary.ts';
import { NOW, sendEnv, sendPolicyDocs, WA } from './send-helpers.js';

export { NOW, WA, sendPolicyDocs };
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

/** A box answer with text (and a thinking block, as the box gives). */
export const answer = (text) => ({
  ok: true,
  kind: 'summary',
  stopReason: 'end_turn',
  content: [
    { type: 'thinking', thinking: 'fake thought' },
    { type: 'text', text },
  ],
  usage: { inputTokens: 10, outputTokens: 10, cacheReadInputTokens: 0 },
  latencyMs: 1,
  waitedMs: 0,
});
export const failure = (code) => ({ ok: false, code });

/** A scripted box: `script(input, n)` answers the n-th call (1-based); every call is kept. */
export function stubBox(script) {
  const calls = [];
  return {
    calls,
    async call(input) {
      calls.push(input);
      return script(input, calls.length);
    },
  };
}

/** The user turn of a box call. */
export const userText = (input) => input.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('\n');

/** The summaries on the send harness: `s.run(tool, input, event)` as tools/call.ts would call the handler. `mode`: the OpenWA mode. */
export function briefEnv({ box, docs, mode = 'fake', ...opts } = {}) {
  const s = sendEnv({ docs: docs ?? sendPolicyDocs(), mode, ...opts });
  const deps = { db: () => s.db, openwa: s.openwa, raise: async () => true, now: () => s.clock.now, mode, ...(box ? { box } : {}) };
  const handlers = summaryHandlers(deps);
  const policy = { ruleset: s.ruleset, directory: s.dir };
  let t = 0;
  async function run(tool, input, ev) {
    const toolUseId = `toolu_b13${++t}`;
    const claim = { eventId: ev.id, toolUseId };
    s.mem.docs('ottistools_actions').push({ eventId: ev.id, toolUseId, tool, status: 'claimed', at: s.clock.now, claim: { by: 'fake-token-1', state: 'running' } });
    const ctx = { tool, input, event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim }, actor: auditActor(ev.actor), caller: { id: 'fake-token-1', kind: 'loop' }, eventId: ev.id, toolUseId, now: s.clock.now, policy, policyOk: true };
    return handlers[tool](ctx);
  }
  /** `n` messages in `chat` from `from`, `agoMin` minutes before NOW, oldest first. */
  function seed(chat, n, { from = WA.partner, agoMin = 60, body = (i) => `fake news number ${i}`, ...more } = {}) {
    const keys = [];
    for (let i = 0; i < n; i++) keys.push(s.wa.receive(chat, { from, body: body(i), timestamp: Math.floor((NOW.getTime() - agoMin * MIN) / 1000) + i, ...more }));
    return keys;
  }
  const carlosEvent = (body = 'what did I miss?') => s.event('wa-message', { chat: WA.carlos, from: WA.carlos, body });
  const scheduleEvent = (date = '2026-12-09') => s.event('schedule', { raw: { date } });
  return { ...s, run, seed, carlosEvent, scheduleEvent, deps };
}

/** Everything sent to WhatsApp, as `chat: text` lines. */
export const sentTexts = (s) => s.sent().map((x) => x.text ?? '');
