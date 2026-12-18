// Shared by ask-*.test.js: the send harness with onAsk wired in, the ask_carlos handler, the intake matcher on
// in-memory owner answers, the expiry sweep, and a schema-checking audit writer. Not a test file.
// Fake data only: no run of 10 digits sits in this file.
import assert from 'node:assert/strict';
import { ObjectId } from 'mongodb';
import { buildDirectory, resolveActor } from '../../rules/index.js';
import { auditRefusal } from '../../tools/audit.ts';
import { auditActor, storedActor } from '../../tools/events/actor.ts';
import { askForSession, askHandlers, askHook } from '../../tools/handlers/ask.ts';
import { createAskSweep } from '../../tools/handlers/expiry.ts';
import { questionMatcher } from '../../tools/handlers/match.ts';
import { sendEnv, sendPolicyDocs, WA } from './send-helpers.js';

export { WA, sendPolicyDocs };
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;

/**
 * `matchDocs`: the policy the matcher decides a yes on; `loadEvent`: the loader of the asked action's event.
 */
export function askEnv({ matchDocs, loadEvent, ...opts } = {}) {
  let hook = null;
  const s = sendEnv({ ...opts, onAsk: (req) => hook(req) });
  const raise = async (type, ids = {}) => {
    s.alerts.push({ type, ids });
    return true;
  };
  const deps = { db: () => s.db, openwa: s.openwa, raise, now: () => s.clock.now, mode: opts.mode ?? 'fake' };
  hook = askHook(deps);
  const tools = askHandlers(deps);
  const audits = [];
  const audit = async (entry) => {
    assert.equal(auditRefusal(entry), null, `audit entry ${entry.type} passes its schema: ${JSON.stringify(entry)}`);
    audits.push(entry);
    return 'written';
  };
  const policy = { ruleset: s.ruleset, directory: s.dir };
  const matchPolicy = matchDocs ? { ruleset: { version: 'match-fixture', rules: matchDocs.rules }, directory: buildDirectory(matchDocs) } : policy;
  const known = new Map();
  const event = (...args) => {
    const ev = s.event(...args);
    known.set(ev.id, ev);
    return ev;
  };
  const matcher = questionMatcher({
    send: { ...deps, onAsk: hook },
    audit,
    policy: { state: () => ({ ok: true, snapshot: matchPolicy }) },
    sealKey: () => Buffer.alloc(32),
    // The stored test event as a handler sees it (the real loader checks its intake seal: tests/db).
    loadEvent:
      loadEvent ??
      (async (_db, id) => {
        const ev = known.get(id);
        return ev ? { id, doc: ev.doc, actor: ev.actor, claim: null } : null;
      }),
  });
  const sweep = createAskSweep({ db: () => s.db, audit, now: () => s.clock.now, mode: opts.mode ?? 'fake' });

  let t = 0;
  /** ask_carlos as tools/call.ts calls it: a claim first, then the handler. */
  async function ask(input, ev, { toolUseId = `toolu_ask${++t}` } = {}) {
    const claim = { eventId: ev.id, toolUseId };
    s.mem.docs('ottistools_actions').push({ _id: new ObjectId(), eventId: ev.id, toolUseId, tool: 'ask_carlos', status: 'claimed', at: s.clock.now, claim: { by: 'fake-token-1', state: 'running' }, ...(opts.mode === 'shadow' ? { shadow: true } : {}) });
    const ctx = {
      tool: 'ask_carlos',
      input,
      event: { id: ev.id, doc: ev.doc, actor: ev.actor, claim },
      actor: auditActor(ev.actor),
      caller: { id: 'fake-token-1', kind: 'loop' },
      eventId: ev.id,
      toolUseId,
      now: s.clock.now,
      policy,
      policyOk: true,
    };
    const out = await tools.ask_carlos(ctx);
    return { ...out, action: () => s.mem.docs('ottistools_actions').find((a) => a.eventId === ev.id && a.toolUseId === toolUseId) };
  }

  let n = 0;
  /**
   * An owner event as intake hands it to the matcher (WhatsApp message or talk line), stored with its actor,
   * one second after the last. `called(links)`: the same event as a handler sees it once linked.
   */
  function answer(text, { quote = null, from = WA.carlos, chat = from, talk = false, at } = {}) {
    if (!at) {
      s.clock.now = new Date(s.clock.now.getTime() + 1000);
      at = s.clock.now;
    }
    n += 1;
    const id = `evt:20261209-fakeansw${String(n).padStart(2, '0')}`;
    const key = `ABCDEF${String(n).padStart(8, '0')}`;
    let raw;
    let identity;
    let view;
    if (talk) {
      raw = { talkId: `fake-line-${n}`, userId: s.carlosUser.toHexString(), text };
      identity = { channel: 'session' };
      view = { chat: { id: 'panel', name: 'Talk page', type: 'panel' }, message: { id: null, text, quoted: null, media: null } };
    } else {
      raw = { id: `false_${chat}_${key}`, chat, sender: from, fromMe: false, type: 'chat', body: text, timestamp: Math.floor(at.getTime() / 1000), quoted: quote ? { id: `true_${chat}_${quote}`, body: '', author: null } : null, mentions: [], isForwarded: false };
      identity = { channel: 'whatsapp', waId: from, forwarded: false };
      const c = s.dir.chatByWaId(chat);
      view = { chat: c ? { id: c._id, name: c.name, type: c.type } : null, message: { id: key, text, quoted: quote ? { id: quote, text: '[question]', from: 'Ottis' } : null, media: null } };
    }
    const actor = storedActor(resolveActor(identity, s.dir));
    const fullView = { event_id: id, kind: talk ? 'carlos-session' : 'wa-message', time_local: '2026-12-09 Wed 10:05 Bogota', sender: { name: 'Fake Owner', in_contacts: true, from_carlos: true }, addressed: true, mentions_carlos: false, forwarded: false, answers_question: null, ...view };
    const event = { _id: id, kind: talk ? 'carlos-session' : 'wa-message', source: talk ? 'tools' : 'injector', at, dedupeKey: talk ? `talk:${raw.talkId}` : `wa:${view.chat?.id}:${key}`, raw, status: 'new' };
    s.mem.docs('events').push({ ...event, actor, chatId: view.chat?.id ?? null });
    const match = () => matcher({ db: s.db, event, actor, view: fullView, directory: matchPolicy.directory, now: s.clock.now });
    const called = (links) => {
      const doc = { ...event, chatId: view.chat?.id ?? null, addressed: true, view: fullView, links, seen: { messages: [], chats: [] }, counters: { modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 }, status: 'taken' };
      return { id, doc, actor: resolveActor(identity, s.dir) };
    };
    return { id, event, actor, view: fullView, match, called };
  }

  return {
    ...s,
    event,
    deps,
    policy,
    audits,
    sweep,
    matcher,
    ask,
    answer,
    hook,
    session: (input) => askForSession(deps, { policy, now: s.clock.now, ...input }),
    questions: () => s.mem.docs('ottistools_questions'),
    approvals: () => s.mem.docs('ottistools_approvals'),
    actionOf: (eventId, toolUseId) => s.mem.docs('ottistools_actions').find((a) => a.eventId === eventId && a.toolUseId === toolUseId),
    /** The owner's presence in the panel, a minute old (newer than any WhatsApp event of theirs). */
    present: () => s.mem.docs('ottismanager_presence').push({ _id: s.carlosUser.toHexString(), at: new Date(s.clock.now.getTime() - MIN) }),
    advance: (ms) => {
      s.clock.now = new Date(s.clock.now.getTime() + ms);
    },
  };
}

/** What the panel writes after its TOTP check: approved by the owner user, now. */
export const approve = (s, p, over = {}) => Object.assign(p, { status: 'approved', approvedBy: s.carlosUser.toHexString(), approvedAt: s.clock.now, ...over });

export const ok = (out) => {
  assert.equal(out.result.is_error, false, JSON.stringify(out.result.content));
  return out.result.content;
};
export const err = (out) => (out.result.is_error ? out.result.content : null);
/** A partner's event in the fake group. addressed false: a reply there needs the owner's OK (send.needs-ok). */
export const partnerEvent = (s, more = {}) => s.event('wa-message', { chat: WA.group, from: WA.partner, body: 'Ottis, can you check the fake invoice?', ...more });
/** Model-facing content: never a WhatsApp id (x@y) nor a phone-length run of digits. */
export function assertModelSafe(content) {
  const json = JSON.stringify(content);
  assert.ok(!/\S@\S/.test(json), `no WhatsApp id in ${json}`);
  assert.ok(!/[0-9]{7,}/.test(json), `no number in ${json}`);
}
