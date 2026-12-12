// The record check (docs/phase-2b.md §12, done-when 3): every action has its event, verdict and
// audit entry. Run per scenario, right after it (the next one clears the limit collections).
// Reads only, as the admin of ottis_test; the result holds ids and counts, never text.
import { ACTION_TOOLS } from './scenarios.mjs';

const ACTS = new Set(ACTION_TOOLS);
const DECIDED = new Set(['allow', 'deny', 'ask']);
/** An action row that ended without reaching the rules has no verdict to show. */
const NO_VERDICT_STATUS = new Set(['claimed', 'refused', 'running']);
/** `posted` never reaches WhatsApp: a send to the talk thread (chat `panel`), or a deny with tell-in-session. */
const postedOk = (r, entry) => r.status === 'posted' && (r.chatId === 'panel' || entry.verdict === 'deny');

/**
 * @param {import('mongodb').Db} adb
 * @param {string} eventId
 * @param {{sendKeys?: string[], closed?: boolean}} opts  closed: the loop closed the event (done or failed)
 * @returns {Promise<{ok: boolean, problems: string[], actions: number, audits: number, unrecordedSends: number}>}
 */
export async function checkRecord(adb, eventId, { sendKeys = [], closed = true } = {}) {
  const problems = [];
  const event = await adb.collection('events').findOne({ _id: eventId }, { projection: { status: 1, outcome: 1, counters: 1 } });
  if (!event) problems.push('the event is missing');
  else if (closed && !['done', 'failed', 'handled'].includes(event.status)) problems.push(`the event is ${event.status}, not closed`);
  const rows = (await adb.collection('ottistools_actions').find({ eventId }).toArray()).filter((r) => ACTS.has(r.tool) && !String(r.toolUseId).startsWith('code:'));
  const audits = await adb.collection('ottistools_audit').find({ eventId }).toArray();
  for (const r of rows) {
    // a session post: a send_message row (toolUseId session-post) with a session.call entry
    const entry = audits.find((a) => (a.type === 'tool.call' || (a.type === 'session.call' && String(r.toolUseId).startsWith('session-'))) && a.toolUseId === r.toolUseId) ?? audits.find((a) => a.type === 'session.call' && String(r.toolUseId).startsWith('session-'));
    const redecided = audits.some((a) => a.type === 'action.redecided' && a.toolUseId === r.toolUseId);
    if (!entry) problems.push(`${r.tool}: no audit entry`);
    else if (entry.type === 'session.call') {
      // a post that went out needs an allow verdict or the owner's recorded yes (action.redecided)
      if (r.status === 'sent' && entry.verdict !== 'allow' && !redecided) problems.push(`${r.tool}: a session post sent without an allow or a recorded yes`);
    } else if ((r.tool === 'send_message' || r.tool === 'relay') && (r.status === 'refused' || r.status === 'done')) {
      // a refusal is on record: the engine's deny, or an error code (never text)
      if (entry.verdict !== 'deny' && !(entry.outcome === 'error' && typeof entry.error === 'string' && entry.error)) problems.push(`${r.tool}: a refused action has neither a deny verdict nor an error code in the audit`);
    } else if ((r.tool === 'send_message' || r.tool === 'relay') && !NO_VERDICT_STATUS.has(r.status) && !postedOk(r, entry) && !DECIDED.has(entry.verdict)) problems.push(`${r.tool}: no verdict in the audit`);
    if (r.status === 'sent' && entry && entry.type !== 'session.call' && entry.verdict !== 'allow' && !redecided) problems.push(`${r.tool}: sent without an allow or a recorded decision`);
  }
  let unrecordedSends = 0;
  for (const key of sendKeys) {
    const a = await adb.collection('ottistools_actions').findOne({ $or: [{ sentKeys: key }, { 'sends.key': key }, { 'notices.sends.key': key }] }, { projection: { _id: 1 } });
    const q = a ? null : await adb.collection('ottistools_questions').findOne({ sentKeys: key }, { projection: { _id: 1 } });
    if (!a && !q) unrecordedSends += 1;
  }
  return { ok: problems.length === 0, problems, actions: rows.length, audits: audits.length, unrecordedSends };
}

/** The record of everything that began since `since` (a flow): each event's check, and every send key once. */
export async function checkRecordSince(adb, since, { sendKeys = [] } = {}) {
  const ids = (await adb.collection('events').find({ at: { $gte: since } }, { projection: { _id: 1 } }).toArray()).map((e) => e._id);
  const total = { ok: true, problems: [], actions: 0, audits: 0, unrecordedSends: 0 };
  for (const [i, id] of ids.entries()) {
    const r = await checkRecord(adb, id, { sendKeys: i === 0 ? sendKeys : [], closed: false });
    total.problems.push(...r.problems);
    total.actions += r.actions;
    total.audits += r.audits;
    total.unrecordedSends += r.unrecordedSends;
  }
  if (ids.length === 0 && sendKeys.length) total.unrecordedSends = sendKeys.length;
  total.ok = total.problems.length === 0 && total.unrecordedSends === 0;
  return total;
}
