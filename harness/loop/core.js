// The loop's core (docs/phase-2b.md §12; harness/loop/README.md): runs one event through the local model
// and the tools service (runEvent), and takes events one at a time (createLoop).
// It never asserts an actor or trust level, answers EVERY tool_use block in order (the box does not check
// pairing), sends the assistant's content back as returned, and closes the event via POST /events/:id/done.
// no retry on a box failure; a paused box stops taking events; box-busy closes the event as failed, no requeue (docs/phase-2b.md §12)
// The wake log is one JSON line per event: ids, counts and outcomes only, never chat text, tool inputs or secrets.
import { randomBytes } from 'node:crypto';

/** The cap per event; the tools' endpoint enforces it too. */
export const MAX_MODEL_CALLS = 5;
/** A tool result longer than this goes back cut, with a marker. */
export const MAX_RESULT_CHARS = 20_000;
export const NUDGE = 'Your text was not delivered. Call send_message, ask_carlos or no_action.';
/** The tools that only read; every other tool but the end tool acts. */
export const READ_TOOLS = Object.freeze(new Set(['get_history', 'list_chats']));
export const END_TOOL = 'no_action';

const ASKED = new Set(['asked', 'asked_carlos', 'awaiting_approval']);
const HELD = new Set(['held']);
const CODE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** A trace id for one wake: trace: and 12 hex digits. */
export const newTrace = () => `trace:${randomBytes(6).toString('hex')}`;

/**
 * Did this event need an answer? Everything but an un-addressed WhatsApp message does; a missing view counts as yes.
 * (docs/phase-2b.md §12)
 */
export function needsAnswer(view) {
  if (!view || typeof view !== 'object') return true;
  if (view.kind !== 'wa-message') return true;
  return view.addressed === true || view.sender?.from_carlos === true || (view.answers_question ?? null) !== null;
}

const cut = (text) => (text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}[…cut]` : text);
const codeOf = (s, fallback) => (typeof s === 'string' && s.length <= 60 && CODE.test(s) ? s : fallback);

/** What one tool result means for the event's outcome: acted, asked, held, or null (an error, or a read). */
function meaning(name, res) {
  if (res.isError || READ_TOOLS.has(name)) return null;
  if (name === END_TOOL) return 'no_action';
  if (name === 'ask_carlos') return 'asked';
  const status = res.content && typeof res.content === 'object' ? res.content.status : undefined;
  if (typeof status === 'string' && ASKED.has(status)) return 'asked';
  if (typeof status === 'string' && HELD.has(status)) return 'held';
  return 'acted';
}

const RANK = { acted: 3, asked: 2, held: 1, no_action: 0 };
function best(meanings) {
  const real = meanings.filter((m) => m && m !== 'no_action');
  if (real.length) return real.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
  return meanings.includes('no_action') ? 'no_action' : null;
}

/**
 * @typedef {object} ToolsClient  (harness/loop/tools-client.js is the HTTP one; tests give a fake)
 * @property {() => Promise<{ok: true, tools: object[], etag: string|null} | {ok: false, reason: string}>} definitions
 * @property {() => Promise<{ok: true, empty: true} | {ok: true, empty: false, eventId: string, view: object|null} | {ok: false, reason: string}>} take
 * @property {(eventId: string) => Promise<{ok: true, remaining: number} | {ok: false, code: string}>} modelCall
 * @property {(a: {eventId: string, toolUseId: string, name: string, input: unknown}) => Promise<{ok: true, isError: boolean, content: unknown} | {ok: false, status: number}>} call
 * @property {(eventId: string, outcome: string, code?: string) => Promise<{ok: boolean}>} done
 *
 * @typedef {object} BoxCaller
 * @property {(input: {kind: 'loop', system?: string, messages: object[], tools: object[]}) => Promise<object>} call
 * @property {() => Promise<{paused: boolean} | null>} [status]
 */

/**
 * Runs one event to its end and closes it. Never throws for a failure of the box or the tools.
 *
 * @param {{tools: ToolsClient, box: BoxCaller, system?: string, definitions: object[], log?: (entry: object) => void, now?: () => number, trace?: () => string}} deps
 * @param {{eventId: string, view?: object|null}} event
 * @returns {Promise<{eventId: string, trace: string, outcome: string, code: string|null, closed: boolean, modelCalls: number, toolCalls: number, paused: boolean}>}
 */
export async function runEvent(deps, { eventId, view = null }) {
  const { tools, box, system, definitions } = deps;
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const trace = (deps.trace ?? newTrace)();
  const startedAt = now();
  const calls = [];
  const meanings = [];
  let modelCalls = 0;
  let paused = false;
  let nudged = false;
  let errors = 0;

  async function finish(outcome, code = null) {
    let closed = false;
    try {
      const r = await tools.done(eventId, outcome, code ?? undefined);
      closed = r.ok === true;
    } catch {
      // the log says it did not close
    }
    log({ type: 'wake', trace, eventId, kind: view?.kind ?? null, at: new Date(startedAt).toISOString(), ms: now() - startedAt, modelCalls, calls, outcome, code, closed });
    return { eventId, trace, outcome, code, closed, modelCalls, toolCalls: calls.length, paused };
  }

  /** The outcome of an event that ran its calls: what acted, else the errors. */
  const settled = (fallbackCode, keepCode = false) => {
    const m = best(meanings);
    if (m) return finish(m, keepCode ? fallbackCode : null);
    return finish('failed', fallbackCode);
  };

  const messages = [{ role: 'user', content: JSON.stringify(view ?? { event_id: eventId }) }];

  while (modelCalls < MAX_MODEL_CALLS) {
    const counted = await tools.modelCall(eventId);
    if (!counted.ok) {
      // no-event: the event is not ours any more, nothing to close
      if (counted.code === 'no-event') {
        log({ type: 'wake', trace, eventId, kind: view?.kind ?? null, at: new Date(startedAt).toISOString(), ms: now() - startedAt, modelCalls, calls, outcome: 'abandoned', code: 'no-event', closed: false });
        return { eventId, trace, outcome: 'abandoned', code: 'no-event', closed: false, modelCalls, toolCalls: calls.length, paused };
      }
      return meanings.length ? settled('cap-reached') : finish('failed', codeOf(counted.code, 'unavailable'));
    }

    const r = await box.call({ kind: 'loop', ...(system ? { system } : {}), messages, tools: definitions });
    modelCalls += 1;
    if (!r.ok) {
      paused = r.code === 'box-paused';
      return meanings.length ? settled(codeOf(r.code, 'box-error'), true) : finish('failed', codeOf(r.code, 'box-error'));
    }

    // as returned, thinking blocks included
    messages.push({ role: 'assistant', content: r.content });
    const uses = r.content.filter((b) => b && b.type === 'tool_use');

    if (uses.length === 0) {
      // A plain-text end_turn: nothing was delivered.
      if (meanings.some((m) => m && m !== 'no_action')) return settled('plain-text'); // it already acted
      if (needsAnswer(view)) {
        if (!nudged) {
          nudged = true;
          messages.push({ role: 'user', content: NUDGE });
          continue;
        }
        return finish('failed', 'no-answer');
      }
      return finish('no_action', 'plain-text');
    }

    // every block gets its own tool_result, in order
    const blocks = [];
    let again = false;
    let stop = false;
    let unknown = false;
    for (const use of uses) {
      const name = typeof use.name === 'string' ? use.name : 'unknown';
      if (stop) {
        // the event stopped mid-turn: the rest are answered, not run
        blocks.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify({ error: 'not-run', message: 'Not run: this event has stopped. Nothing was done.' }), is_error: true });
        calls.push({ tool: name, outcome: 'error', error: 'not-run' });
        continue;
      }
      const res = await tools.call({ eventId, toolUseId: use.id, name, input: use.input });
      let result;
      if (res.ok) result = res;
      else if (res.unknown) {
        // sent, no answer: never "nothing was done", never retried
        result = { isError: true, content: { error: 'unknown-outcome', message: 'No answer came back, so whether this was done is unknown. Do not repeat it.' } };
        stop = true;
        unknown = true;
      } else {
        // never reached a tool: the model hears "nothing was done"
        result = { isError: true, content: { error: 'unavailable', message: 'The service cannot do this now; nothing was done.' } };
        if (res.status === 0 || res.status >= 500) stop = true;
      }
      const code = result.isError && result.content && typeof result.content === 'object' ? codeOf(result.content.error, 'error') : null;
      calls.push(code ? { tool: name, outcome: 'error', error: code } : { tool: name, outcome: 'ok' });
      meanings.push(meaning(name, result));
      if (result.isError) {
        errors += 1;
        again = true;
        if (code === 'cap-reached') stop = true;
      }
      if (READ_TOOLS.has(name)) again = true;
      blocks.push({ type: 'tool_result', tool_use_id: use.id, content: cut(JSON.stringify(result.content)), ...(result.isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: blocks });

    if (stop) return settled(unknown ? 'unknown-outcome' : errors ? 'tool-error' : 'unavailable');
    // only successful acts and end calls this turn: done; a read or an error goes back to the model
    if (!again) return settled('tool-error');
  }
  return settled('cap-reached');
}

/**
 * A loop over one tools client and one box caller: pins the tool definitions' ETag (a change halts the
 * loop), checks the box is not paused, takes the oldest queued event and runs it.
 *
 * @param {{tools: ToolsClient, box: BoxCaller, system?: string | (() => string), log?: (entry: object) => void, now?: () => number, trace?: () => string}} deps
 *   system: the text, or a function asked once per event (the names it lists can change)
 */
export function createLoop(deps) {
  let pinned = null;
  let halted = null;
  return {
    /** Why the loop stopped for good (definitions-changed, definitions-unavailable), or null. */
    halted: () => halted,
    /** One step: {state: 'idle' | 'paused' | 'halted' | 'error' | 'ran', ...}. */
    async next() {
      if (halted) return { state: 'halted', reason: halted };
      if (deps.box.status) {
        const s = await deps.box.status();
        if (s?.paused) return { state: 'paused' };
      }
      const d = await deps.tools.definitions();
      if (!d.ok) return { state: 'error', reason: d.reason };
      if (pinned === null) pinned = d.etag;
      else if (d.etag !== pinned) {
        halted = 'definitions-changed';
        return { state: 'halted', reason: halted };
      }
      const t = await deps.tools.take();
      if (!t.ok) return { state: 'error', reason: t.reason };
      if (t.empty) return { state: 'idle' };
      const system = typeof deps.system === 'function' ? deps.system() : deps.system;
      const out = await runEvent({ ...deps, system, definitions: d.tools }, { eventId: t.eventId, view: t.view });
      return { state: 'ran', ...out };
    },
  };
}
