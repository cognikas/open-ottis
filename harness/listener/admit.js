// The gate for one WhatsApp message, shared by the listener and the test injector (docs/phase-2b.md §4.1):
// wake, then deliver; only a message both allow becomes an insert doc. Pure: no database, no clock.
import { decide, deliverRequest, wakeRequest } from '../../rules/index.js';
import { expiresAtFor, newEventId, timeZoneOf } from '../../tools/events/model.ts';
import { messageFromWaRaw, waDedupeKey, waRawFromMessage } from '../../tools/events/raw.ts';

export const SOURCES = Object.freeze(['listener', 'injector']);

// a message stamped further ahead than this is given the time it arrived
const MAX_AHEAD_MS = 2 * 60 * 1000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** An event's time: its message's timestamp, unless missing or too far ahead; then now plus `index` ms. */
export function eventAt(raw, now, index = 0) {
  const own = typeof raw.timestamp === 'number' ? new Date(raw.timestamp * 1000) : null;
  const usable = own && !Number.isNaN(own.getTime()) && own.getTime() <= now.getTime() + MAX_AHEAD_MS;
  return usable ? own : new Date(now.getTime() + index);
}

/**
 * @param entry {{msg, sentKeys?, isFollowUp?, paused?, rateLimited?}}
 * @param policy {{ruleset, directory}}
 * @param opts {{now: Date, source: 'listener'|'injector', index?: number}}  index: ms added to `now` when the message has no timestamp
 * @returns {{woken: false, step, ruleId, reason} | {woken: true, reason, doc}}
 */
export function admit(entry, { ruleset, directory }, { now, source, index = 0 }) {
  if (!SOURCES.includes(source)) throw new TypeError('admit: source must be listener or injector');
  if (!isObject(entry) || !isObject(entry.msg)) return { woken: false, step: 'input', ruleId: null, reason: 'not-a-message' };
  const raw = waRawFromMessage(entry.msg);
  if (!raw) return { woken: false, step: 'input', ruleId: null, reason: 'no-id-chat-or-sender' };
  const nowIso = now.toISOString();
  // the gate sees exactly what the event will hold
  const wake = wakeRequest({ msg: messageFromWaRaw(raw), sentKeys: entry.sentKeys ?? [], isFollowUp: entry.isFollowUp ?? false }, directory, nowIso);
  const w = decide(wake, ruleset);
  if (w.verdict !== 'allow') return { woken: false, step: 'wake', ruleId: w.ruleId, reason: w.reason };
  const chatRef = wake.target.id ?? raw.chat;
  const deliver = deliverRequest({ chat: chatRef, sender: raw.sender, wakeReason: w.reason, paused: entry.paused ?? false, rateLimited: entry.rateLimited ?? null }, directory, nowIso);
  const d = decide(deliver, ruleset);
  if (d.verdict !== 'allow') return { woken: false, step: 'deliver', ruleId: d.ruleId, reason: d.reason };
  const at = eventAt(raw, now, index);
  // only code constants and `raw`: nothing in a message sets a field here
  const doc = {
    _id: newEventId(at, timeZoneOf(directory)),
    kind: 'wa-message',
    source,
    at,
    expiresAt: expiresAtFor(at, directory),
    dedupeKey: waDedupeKey(chatRef, raw),
    raw,
    status: 'new',
  };
  return { woken: true, reason: w.reason, doc };
}
