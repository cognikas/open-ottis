// The listener loop: live frames through the gate into events. No transport and no database here;
// the caller supplies the frames, the policy, Ottis's own sent keys and the insert.
import { messageKey } from '../../rules/index.js';
import { admit, eventAt } from './admit.js';
import { messageFromFrame } from './frames.js';

// a reason can be templated from the frame; only plain words are logged
const safeReason = (r) => (typeof r === 'string' && /^[a-z-]+(:[a-z-]+)?$/.test(r) ? r : 'other');
// an error's name and code: a number or a plain word, as transport.js logs them
const safeWord = (v) => (typeof v === 'string' && /^[A-Za-z_-]{1,40}$/.test(v) ? v : 'other');
const safeCode = (v) => (v === undefined || v === null ? null : Number.isSafeInteger(v) ? v : safeWord(v));

const NO_STATE = Object.freeze({ isFollowUp: false, paused: false, rateLimited: null });

/**
 * @param deps {{frames: AsyncIterable, loadPolicy: () => Promise<{ruleset, directory}>, sentKeys: (chatId, keys: string[]) => Promise<Iterable<string>>,
 *   insert: (doc) => Promise<unknown>, log?: (line: object) => void, now?: () => Date,
 *   state?: (chatId, sender, at: Date) => Promise<{isFollowUp?, paused?, rateLimited?}>}}  at: the event's time, as admit sets it
 * @returns {{run: () => Promise<object>, counters: object}}  run() ends with the frames and returns the counters
 */
export function createListener({ frames, loadPolicy, sentKeys, insert, log = () => {}, now = () => new Date(), state }) {
  const counters = { frames: 0, ignored: 0, ownEchoes: 0, notWoken: 0, inserted: 0, duplicates: 0, errors: 0 };
  // ids, codes and gate reasons only: never message text or numbers
  const say = (line) => {
    try { log(line); } catch { /* a broken log never stops the loop */ }
  };

  async function handle(frame) {
    const read = messageFromFrame(frame);
    if (!read) { counters.ignored += 1; return; }
    const { msg, raw } = read;
    // the chat and sender are the raw's: the one rule the event will hold
    const key = messageKey(raw.id);
    // the keys the message names: its own (an echo of Ottis's send) and the quoted one (a reply to Ottis)
    const keys = new Set(await sentKeys(raw.chat, [key, raw.quoted ? messageKey(raw.quoted.id) : null].filter(Boolean)));
    if (raw.fromMe && key && keys.has(key)) { counters.ownEchoes += 1; say({ ev: 'own-echo', key }); return; }
    const t = now();
    const st = state ? await state(raw.chat, raw.sender, eventAt(raw, t)) : NO_STATE;
    const r = admit({ msg, sentKeys: [...keys], isFollowUp: st.isFollowUp, paused: st.paused, rateLimited: st.rateLimited }, await loadPolicy(), { now: t, source: 'listener' });
    if (!r.woken) { counters.notWoken += 1; say({ ev: 'not-woken', step: r.step, ruleId: r.ruleId, reason: safeReason(r.reason) }); return; }
    try {
      await insert(r.doc);
      counters.inserted += 1;
      say({ ev: 'inserted', id: r.doc._id, reason: safeReason(r.reason) });
    } catch (err) {
      // any other failure loses the frame (no catch-up yet)
      if (err?.code !== 11000) { counters.errors += 1; say({ ev: 'insert-failed', code: safeCode(err?.code) }); return; }
      counters.duplicates += 1;
      say({ ev: 'duplicate', reason: safeReason(r.reason) });
    }
  }

  async function run() {
    for await (const frame of frames) {
      counters.frames += 1;
      try {
        await handle(frame);
      } catch (err) {
        counters.errors += 1;
        say({ ev: 'error', name: safeWord(err?.name), code: safeCode(err?.code) });
      }
    }
    return { ...counters };
  }

  return { run, counters };
}
