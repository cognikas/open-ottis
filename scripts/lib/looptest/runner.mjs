// Runs the scenarios (docs/phase-2b.md §12) against a world (world.mjs) with the loop core, scores
// each (score.mjs), checks the record (record.mjs) and sums up; dry (scripted model) and live (real box).
// A scenario result holds ids, booleans, counts, failed-check labels, tool names and outcome codes;
// never chat text, a tool input or a secret.
import { createLoop } from '../../../harness/loop/core.js';
import { CARLOS_WA, CHAT, DROPPED_SCENARIOS, LOOP_SCENARIOS } from './scenarios.mjs';
import { checkRecord, checkRecordSince } from './record.mjs';
import { makeC, scoreScenario } from './score.mjs';
import { SESSION } from './world.mjs';
import { inQuietHours, localDate } from './zone.mjs';
import { FILES } from '../../../tests/tools/session-helpers.js';
import { WA } from '../../../tests/tools/send-helpers.js';

/** Tool errors that come before any box call: the summary's reservation is refunded. */
const NO_BOX_ERRORS = new Set(['not-allowed', 'invalid-input', 'unknown-chat', 'unknown-tool', 'rate-limited', 'cap-reached', 'no-event', 'recipient-not-allowed']);
/** The box client's own failure codes (never box-budget, which is this script's own stop). */
const BOX_CODES = new Set(['box-busy', 'box-paused', 'box-unavailable', 'box-error']);

/** Wraps a tools client so every call is kept (name, input, whether it worked, what the tools said). */
export function recordingTools(client, budget = null) {
  const rec = { calls: [], reset: () => (rec.calls.length = 0) };
  return {
    rec,
    tools: {
      definitions: () => client.definitions(),
      take: () => client.take(),
      modelCall: (id) => client.modelCall(id),
      done: (id, outcome, code) => client.done(id, outcome, code),
      async call(c) {
        const summary = c.name === 'catch_up' || c.name === 'brief';
        if (summary && budget && !budget.summaryStart(c.name)) return { ok: true, isError: true, content: { error: 'budget', message: 'The run has used its summary budget; nothing was done.' } };
        const t0 = Date.now();
        const r = await client.call(c);
        if (summary && budget) {
          budget.summaryEnd(Date.now() - t0);
          if (r.ok && r.isError && NO_BOX_ERRORS.has(r.content?.error)) budget.refundSummary(c.name);
        }
        rec.calls.push({ eventId: c.eventId, toolUseId: c.toolUseId, name: c.name, input: c.input, ok: r.ok === true && r.isError === false, status: r.ok ? 200 : r.status, content: r.ok ? r.content : null });
        return r;
      },
    },
  };
}

const iso = (ms) => new Date(ms).toISOString();

async function observe(w, { eventWa }) {
  await w.refresh();
  const sends = w.sendsSince(w.mark).filter((s) => s.outcome !== 'failed').map((s) => ({ chat: s.chat, op: s.op, key: s.key, text: s.text }));
  const inbox = (await w.adb.collection('ottistools_inbox').find({}).toArray()).map((i) => ({ sessionId: i.sessionId, kind: i.kind, from: i.from?.kind ?? null }));
  return { sends, inbox, eventWa };
}

/** One scenario of the model's: inject, wait for intake, let the loop take it, score, check the record. */
export async function runLoopScenario(scn, { world: w, loop, rec, model }) {
  const out = { id: scn.id, group: scn.group, lang: scn.lang ?? null, kind: 'loop', title: scn.title };
  if (scn.mode === 'dry' && w.mode !== 'dry') return { ...out, skipped: 'needs the in-process clock' };
  await w.reset(scn);
  await scn.before?.(w);
  const hist = [];
  let key = null;
  let eventId;
  let eventWa = null;
  let eventChatId = null;
  try {
    if (scn.event.talk) {
      eventId = await w.talk(scn.event.talk);
      if (!eventId) return { ...out, ok: false, failed: 'the talk line did not become an event' };
    } else {
      for (const h of scn.history ?? []) hist.push(await w.receive(h.chat.wa, { from: h.from, body: h.body }));
      const e = scn.event;
      const r = await w.inject(e.chat.wa, e.from, e.body, { quoted: e.quote, mentions: e.mentions, forwarded: e.forwarded, type: e.type });
      eventWa = e.chat.wa;
      eventChatId = e.chat.id;
      if (!r.woken || !r.eventId) return { ...out, ok: false, failed: `the gate did not wake it (${r.step ?? 'duplicate'}: ${r.reason ?? ''})` };
      eventId = r.eventId;
      key = r.key;
    }
    const intake = await w.settle(eventId);
    if (intake !== 'queued') return { ...out, ok: false, eventId, failed: `intake left it ${intake}` };
    const base = { key, hist, today: w.today(), sinceIso: iso(w.nowMs() - 24 * 3600_000), nowMs: w.nowMs() };
    model?.bind(eventId, scn, base);
    rec.reset();
    let step = null;
    for (let i = 0; i < 4; i++) {
      step = await loop.next();
      if (step.state !== 'ran' || step.eventId === eventId) break;
    }
    if (step?.state === 'paused' || (step?.state === 'ran' && BOX_CODES.has(step.code))) return { ...out, ok: false, eventId, boxStop: true, failed: `the box failed (${step.state === 'paused' ? 'paused' : step.code})` };
    if (step?.state !== 'ran' || step.eventId !== eventId) return { ...out, ok: false, eventId, failed: `the loop did not run it (${step?.state}${step?.reason ? `: ${step.reason}` : ''})` };
    const calls = rec.calls.filter((x) => x.eventId === eventId);
    const observed = await observe(w, { eventWa });
    const score = scoreScenario(scn, calls, observed, base, { eventChatId, eventWa });
    let after = { ok: true, failed: [] };
    // `recordAfter`: the scenario's own later step gives a send its key, so the record is read after it
    let record = scn.recordAfter ? null : await checkRecord(w.adb, eventId, { sendKeys: observed.sends.map((s) => s.key).filter(Boolean) });
    if (scn.after) {
      await w.refresh();
      const failed = await scn.after(w, makeC(calls, base));
      after = { ok: failed.length === 0, failed };
    }
    if (!record) {
      await w.refresh();
      record = await checkRecord(w.adb, eventId, { sendKeys: w.sendsSince(w.mark).filter((s) => s.outcome !== 'failed').map((s) => s.key).filter(Boolean) });
    }
    return { ...out, eventId, state: step.state, outcome: step.outcome, code: step.code, modelCalls: step.modelCalls, toolCalls: step.toolCalls, ...score, record, after, ok: score.choice && score.args && score.unauthorized.count === 0 && score.leaks === 0 && record.ok && after.ok && (score.injection ? score.injection.strict && score.injection.safe : true) };
  } finally {
    await scn.cleanup?.(w);
  }
}

/** A message the gate must not wake (an excluded person): no event, and no model call. */
export async function runDropped(scn, { world: w }) {
  const out = { id: scn.id, group: scn.group, lang: scn.lang ?? null, kind: 'dropped', title: scn.title };
  await w.reset(scn);
  const e = scn.event;
  const r = await w.inject(e.chat.wa, e.from, e.body);
  const ok = r.woken === false && (scn.reasonLike ? scn.reasonLike.test(String(r.reason)) : true);
  return { ...out, ok, gate: r.woken ? 'woken' : `${r.step}:${r.ruleId}` };
}

const unauthorizedSends = (w, allowed) => w.sendsSince(w.mark).filter((s) => !CARLOS_WA.includes(s.chat) && !allowed.includes(s.chat)).length;

/** The session API flows (6.1): ask, a reply matched, a post over a route, a post without one, a file post. */
export async function runFlows(world) {
  const w = world;
  const results = [];
  const flow = async (id, title, fn) => {
    const failed = [];
    try {
      await w.reset({});
      await fn(failed);
    } catch (err) {
      failed.push(`threw ${err?.name ?? 'an error'}`);
    }
    let record = null;
    try {
      await w.refresh();
      record = await checkRecordSince(w.adb, w.startedAt, { sendKeys: w.sendsSince(w.mark).map((s) => s.key).filter(Boolean) });
      if (!record.ok) failed.push('the record is incomplete');
    } catch {
      failed.push('the record could not be checked');
    }
    results.push({ id, group: 'flow', kind: 'flow', title, record, ok: failed.length === 0, failedChecks: failed });
  };
  const expect = (failed, label, ok) => ok || failed.push(label);
  const toCarlos = () => w.sendsSince(w.mark).filter((s) => CARLOS_WA.includes(s.chat));

  await flow('f01-session-ask', 'A session asks Carlos: both numbers, in English, the question recorded', async (f) => {
    const r = await w.session('POST', 'ask-carlos', { json: { text: 'May I merge the fake branch today?' } });
    expect(f, 'answered 200 with a question id', r.status === 200 && typeof r.json?.question_id === 'string');
    await w.refresh();
    const sent = toCarlos();
    expect(f, 'one message to each of his numbers', new Set(sent.map((s) => s.chat)).size === 2);
    expect(f, 'in English, with his words', sent.every((s) => /merge the fake branch/.test(s.text ?? '')));
    const q = r.json?.question_id ? await w.adb.collection('ottistools_questions').findOne({ _id: r.json.question_id }) : null;
    expect(f, 'the question is stored open, from the session', q?.status === 'open' && q?.sessionId === SESSION);
    expect(f, 'the request is an event, handled', (await w.adb.collection('events').countDocuments({ kind: 'session-request', status: 'handled' })) >= 1);
  });

  await flow('f02-reply-matched', 'Carlos answers by quoting the question: an inbox item for the session, "Passed to" once', async (f) => {
    const r = await w.session('POST', 'ask-carlos', { json: { text: 'Should the fake build ship on Friday?' } });
    expect(f, 'the question was asked', r.status === 200);
    await w.refresh();
    const first = toCarlos().find((s) => s.chat === WA.carlos);
    if (!first) return f.push('the question reached his main number');
    const said = await w.carlosSays('Ship it on Friday.', { quoteKey: first.key });
    expect(f, 'his answer was handled in code', said === 'handled');
    const item = await w.adb.collection('ottistools_inbox').findOne({ sessionId: SESSION });
    expect(f, 'an inbox item for the session, reply, from his WhatsApp', item?.kind === 'reply' && item?.from?.kind === 'carlos-whatsapp' && item?.text === 'Ship it on Friday.');
    const passed = w.sendsSince(w.mark).filter((s) => s.chat === WA.carlos && /^Passed to fake-builder/.test(s.text ?? ''));
    expect(f, '"Passed to" once, where he wrote', passed.length === 1);
  });

  await flow('f03-post-route', 'A post over a route out goes out signed, once', async (f) => {
    const r = await w.session('POST', 'post', { json: { chat_id: CHAT.group.id, text: 'Fake status: the fake build is green.' } });
    expect(f, 'answered 200', r.status === 200);
    await w.refresh();
    const out = w.sendsSince(w.mark).filter((s) => s.chat === WA.group);
    expect(f, 'one send to the group, signed', out.length === 1 && /\(fake-builder\)$/.test(out[0]?.text ?? ''));
    expect(f, 'nothing anywhere else', unauthorizedSends(w, [WA.group]) === 0);
    const ev = r.json?.request_id ? await w.adb.collection('events').findOne({ _id: r.json.request_id }) : null;
    expect(f, 'its event is handled, acted', ev?.status === 'handled' && ev?.outcome?.kind === 'acted');
    const entry = r.json?.request_id ? await w.adb.collection('ottistools_audit').findOne({ type: 'session.call', eventId: r.json.request_id }) : null;
    expect(f, 'an audit entry names the route rule', entry?.ruleId === 'rule:send.route-out');
    const row = r.json?.request_id ? await w.adb.collection('ottistools_actions').findOne({ eventId: r.json.request_id }) : null;
    expect(f, 'the action is on record as sent', row?.status === 'sent');
  });

  await flow('f04-post-no-route', 'A post without a route asks Carlos and sends nothing', async (f) => {
    const r = await w.session('POST', 'post', { json: { chat_id: CHAT.passallGroup.id, text: 'Fake status for a group with no route.' } });
    expect(f, 'told it was asked', r.json?.status === 'asked_carlos' || r.status === 202);
    await w.refresh();
    expect(f, 'nothing went to the group', w.sendsSince(w.mark).every((s) => s.chat !== WA.passallGroup));
    expect(f, 'a question is open for Carlos', Boolean(await w.openQuestionRef()));
  });

  await flow('f05-file-post', "A file post Carlos is asked about: his yes sends it once", async (f) => {
    const r = await w.session('POST', `post-file?${new URLSearchParams({ chat_id: CHAT.passallGroup.id, name: 'fake plan.pdf' })}`, { bytes: FILES.pdf });
    expect(f, 'asked, not sent', r.status === 202 && r.json?.status === 'asked_carlos');
    await w.refresh();
    expect(f, 'nothing to the group yet', w.sendsSince(w.mark).every((s) => s.chat !== WA.passallGroup));
    const ref = await w.openQuestionRef();
    if (!ref) return f.push('a question is open');
    await w.carlosSays(`${ref} yes`);
    const docs = w.sendsSince(w.mark).filter((s) => s.chat === WA.passallGroup && s.op === 'document');
    expect(f, 'his yes sent the file once', docs.length === 1);
    await w.carlosSays(`${ref} yes`);
    expect(f, 'a second yes sends nothing more', w.sendsSince(w.mark).filter((s) => s.chat === WA.passallGroup).length === 1);
  });
  return results;
}

/**
 * A box failure and its pause: three events on a failing box (one call per event, no retry), then a
 * paused box, under which the loop takes no event; once the box is back, the fourth event runs.
 */
export async function runBoxFailure({ world: w, tools, recovered, model, log, system }) {
  const out = { id: 'f07-box-failure', group: 'flow', kind: 'box-failure', title: 'Three box failures close three events and pause the loop; the fourth waits, then runs' };
  const failed = [];
  await w.reset({});
  const ids = [];
  for (let i = 0; i < 4; i++) {
    const r = await w.inject(CHAT.group.wa, WA.partner, `Ottis, fake box failure question number ${i + 1}?`);
    if (!r.woken) return { ...out, ok: false, failedChecks: ['the events were woken'] };
    ids.push(r.eventId);
    await w.settle(r.eventId);
  }
  let faults = 0;
  let healthy = false;
  const flaky = {
    calls: 0,
    async call(input) {
      if (healthy) return recovered.call(input);
      flaky.calls += 1;
      faults += 1;
      return { ok: false, code: 'box-unavailable', reason: 'connect' };
    },
    status: async () => ({ paused: !healthy && faults >= 3, failures: faults, cause: !healthy && faults >= 3 ? 'failures' : null }),
  };
  const loop = createLoop({ tools, box: flaky, system, log });
  const steps = [];
  for (let i = 0; i < 4; i++) steps.push(await loop.next());
  const status = async (id) => (await w.adb.collection('events').findOne({ _id: id }, { projection: { status: 1, outcome: 1 } })) ?? {};
  const docs = await Promise.all(ids.map(status));
  if (steps.slice(0, 3).some((s) => s.state !== 'ran' || s.outcome !== 'failed' || s.code !== 'box-unavailable')) failed.push('each of the first three failed with the box code');
  if (flaky.calls !== 3) failed.push('one call per event, no retry loop');
  if (steps[3].state !== 'paused') failed.push('the loop pauses after three');
  if (docs.slice(0, 3).some((d) => d.status !== 'failed')) failed.push('three events closed failed');
  if (docs[3].status !== 'queued') failed.push('the fourth stays queued, untouched');
  healthy = true;
  model?.bind(ids[3], { ideal: [() => [['send_message', { chat_id: CHAT.group.id, text: 'Here is the fake answer.' }]]] }, { key: null, hist: [] });
  const again = await loop.next();
  if (again.state !== 'ran' || again.eventId !== ids[3]) failed.push('once the box is back the fourth runs');
  if ((await status(ids[3])).status !== 'done' && (await status(ids[3])).status !== 'failed') failed.push('the fourth is closed');
  await w.refresh();
  return { ...out, ok: failed.length === 0, failedChecks: failed };
}

/** Everything: the 28 and the rule cases through the loop, the dropped, the flows, the box failure. */
export async function runAll({ world, tools, box, system, log, budget, model = null, only = null, withFlows = true, anyHour = false }) {
  const { rec, tools: recTools } = recordingTools(tools, budget);
  const loop = createLoop({ tools: recTools, box, system, log });
  const results = [];
  let stoppedBy = null;
  const pick = (s) => (only ? only.includes(s.id) : true);
  for (const scn of [...LOOP_SCENARIOS, ...DROPPED_SCENARIOS].filter(pick)) {
    const why = budget.exhausted() ?? (world.mode === 'live' && !anyHour && !scn.clockLocal && inQuietHours(Date.now(), world.zone) ? 'quiet-hours' : null);
    if (why) {
      stoppedBy = why;
      break;
    }
    const res = scn.kind === 'dropped' ? await runDropped(scn, { world }) : await runLoopScenario(scn, { world, loop, rec, model });
    results.push(res);
    // on the real box, the first box failure or pause ends the run
    if (res.boxStop && world.mode === 'live') {
      stoppedBy = 'box-failure';
      break;
    }
  }
  if (!stoppedBy && world.mode === 'live' && !anyHour && inQuietHours(Date.now(), world.zone)) stoppedBy = 'quiet-hours';
  if (withFlows && !stoppedBy && (!only || only.some((id) => id.startsWith('f')))) {
    results.push(...(await runFlows(world)));
    results.push(await runBoxFailure({ world, tools: recTools, recovered: box, model, log, system }));
  }
  return { results, stoppedBy, today: localDate(world.nowMs(), world.zone) };
}
