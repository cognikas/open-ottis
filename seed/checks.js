// Checks on a planned seed before anything is written: schemas, the state through the ruleset, directory
// and loader, decide() spot checks, and writeBlockers (the one decision on whether --write may run). No I/O.
import {
  buildDirectory,
  checkDirectory,
  decide,
  relayRequest,
  sendRequest,
  validateDoc,
  validateRuleset,
  wakeRequest,
} from '../rules/index.js';
import { loadPolicy } from '../db/load-policy.js';
import { COLLECTIONS } from '../db/collections.js';
import { maskText } from './mask.js';
import { BLOCKING_CODES } from './plan.js';
import { byId, localDay, zonedToIso } from './util.js';

const MONITORED = new Set(['address-gated', 'pass-all']);

/** Every planned document checked with validateDoc. @returns {{collection, id, errors: string[]}[]} only the invalid ones */
export function validatePlan(docs) {
  const out = [];
  for (const [collection, entity] of Object.entries(COLLECTIONS)) {
    for (const doc of docs[collection] ?? []) {
      const errors = validateDoc(entity, doc);
      if (errors.length) out.push({ collection, id: typeof doc?._id === 'string' ? doc._id : '(no _id)', errors });
    }
  }
  return out;
}

/** The rules the database will hold after a write: the planned ones plus the locked defaults (owned by migrate). */
export function plannedRules(docs, defaults) {
  const planned = new Set((docs.rules ?? []).map((r) => r._id));
  const locked = defaults.filter((r) => r.locked === true && !planned.has(r._id)).map((r) => structuredClone(r));
  return [...locked, ...(docs.rules ?? [])].sort(byId);
}

/** A stand-in for a Mongo db that serves fixed documents to loadPolicy (find, sort, toArray only). */
export function memoryDb(state) {
  return {
    collection: (name) => ({
      find: () => ({
        sort: () => ({ toArray: async () => structuredClone(state[name] ?? []).sort(byId) }),
      }),
    }),
  };
}

const safe = (e) => maskText(String(e?.message ?? e));

/**
 * A whole state (collection -> documents) through the ruleset, directory and loader checks.
 * @returns {Promise<{ok: boolean, ruleset: string[], directory: {ok: boolean, error?: string}, problems: object[],
 *   loader: {ok: boolean, error?: string, version?: string}, lockedRules: number}>}  error strings are masked
 */
export async function checkState(state, now) {
  const rules = state.rules ?? [];
  const result = { ok: false, ruleset: validateRuleset(rules), directory: { ok: true }, problems: [], loader: { ok: true }, lockedRules: rules.filter((r) => r.locked === true).length };
  try {
    const directory = buildDirectory(state);
    result.problems = checkDirectory(directory, now).map((p) => ({ ...p, detail: maskText(p.detail) }));
  } catch (e) {
    result.directory = { ok: false, error: safe(e) };
  }
  try {
    const { ruleset } = await loadPolicy(memoryDb(state));
    result.loader.version = ruleset.version;
  } catch (e) {
    result.loader = { ok: false, error: safe(e) };
  }
  result.ok = !result.ruleset.length && result.directory.ok && !result.problems.length && result.loader.ok;
  return result;
}

/** The planned state: the plan plus the locked rules migrate asserts. Same result as checkState, plus lockedFromMigrate. */
export async function checkPlannedState(docs, defaults, now) {
  const rules = plannedRules(docs, defaults);
  const result = await checkState({ ...docs, rules }, now);
  return { ...result, lockedFromMigrate: result.lockedRules };
}

/** How many of the locked default rules the database holds (migrate writes them; the seed never does). */
export function lockedInDatabase(stored, defaults) {
  const ids = new Set(defaults.filter((r) => r.locked === true).map((r) => r._id));
  return { expected: ids.size, present: (stored.rules ?? []).filter((r) => ids.has(r._id)).length };
}

/** Reasons --write refuses, as codes; empty = it may run. */
export const WRITE_BLOCKERS = Object.freeze([
  'blocking-warnings', // a warning with severity blocking
  'invalid-documents', // a planned document fails its schema
  'planned-state-invalid', // validateRuleset, buildDirectory, checkDirectory or the loader fail on the plan
  'database-not-compared', // the database could not be read
  'merged-state-invalid', // the same checks fail on the database merged with the writes
  'locked-rules-missing', // not every locked default rule is in the database (run pnpm migrate)
  'spot-checks-failed', // a decide() spot check did not come out as expected
  'plan-file-not-written', // the plan file was not written to a git-ignored path
  'widening-change', // an update to a stored document would widen access
]);

/**
 * The one decision on whether --write may run. Pure.
 * @param {{warnings: object[], validation: object[], planned: object|null, database: {ok: boolean},
 *   comparison: object|null, merged: object|null, locked: {expected: number, present: number}|null,
 *   spot: {ok: number, total: number}|null, planFile: {written: boolean, ignored: boolean}|null}} input
 * @returns {string[]} codes from WRITE_BLOCKERS
 */
export function writeBlockers(input) {
  const { warnings, validation, planned, database, comparison, merged, locked, spot, planFile } = input;
  const out = [];
  const blocking = new Set(BLOCKING_CODES);
  if ((warnings ?? []).some((w) => w.severity === 'blocking' || blocking.has(w.code))) out.push('blocking-warnings');
  if (!Array.isArray(validation) || validation.length) out.push('invalid-documents');
  if (!planned?.ok) out.push('planned-state-invalid');
  if (!database?.ok || !comparison) out.push('database-not-compared');
  if (!merged?.ok) out.push('merged-state-invalid');
  if (!locked || locked.expected === 0 || locked.present !== locked.expected) out.push('locked-rules-missing');
  if (!spot || spot.total === 0 || spot.ok !== spot.total) out.push('spot-checks-failed');
  if (!planFile?.written || !planFile.ignored) out.push('plan-file-not-written');
  if (comparison && Object.values(comparison).some((r) => (r.changed ?? []).some((c) => c.widening?.length))) out.push('widening-change');
  return out;
}

/** The next local noon at or after `now`: a daytime time for send checks (quiet hours aside). */
export function checkTime(now, timeZone) {
  const day = localDay(now, timeZone);
  const noon = zonedToIso({ ...day, h: 12 }, timeZone);
  if (Date.parse(noon) >= Date.parse(now)) return noon;
  const next = new Date(Date.UTC(day.y, day.mo - 1, day.d + 1));
  return zonedToIso({ y: next.getUTCFullYear(), mo: next.getUTCMonth() + 1, d: next.getUTCDate(), h: 12 }, timeZone);
}

/**
 * decide() on the planned state, for the plan file: rows carry ids, the verdict and the rule only.
 * @returns {{rows: {check, target, expected, verdict, ruleId, ok}[], summary: {check, total, ok}[],
 *   checks: {check, target, expected, verdict, ruleId, ok}[]}}  rows: for the plan file (route rows
 *   summarised); checks: every check, for comparing two states (policy/proposals.js)
 */
export function spotChecks(docs, defaults, now) {
  const rules = plannedRules(docs, defaults);
  const ruleset = { version: 'seed-plan', rules };
  const directory = buildDirectory(docs);
  const tz = directory.settings?.timezone ?? 'Etc/UTC';
  const at = checkTime(now, tz);
  const ts = Math.floor(Date.parse(at) / 1000);
  const rows = []; // shown in the plan
  const all = []; // every check, for the totals
  const summary = [];

  // A WhatsApp id no document holds ("a member Ottis does not know").
  let n = 1;
  const freshId = () => {
    for (;;) {
      const id = `${String(n++).padStart(15, '0')}@lid`;
      if (!directory.personByWaId(id) && !directory.chatByWaId(id)) return id;
    }
  };
  const stranger = freshId();
  let g = 900;
  const freshGroup = () => {
    for (;;) {
      const id = `120363${String(g++).padStart(12, '0')}@g.us`;
      if (!directory.chatByWaId(id)) return id;
    }
  };
  const msg = (chat, sender, extra = {}) => ({
    id: `false_${chat}_AAAAAAAAAAAAAAAAAAAA${String(rows.length).padStart(4, '0')}`,
    chatId: chat,
    from: chat.endsWith('@g.us') ? chat : sender,
    ...(chat.endsWith('@g.us') ? { author: sender } : {}),
    type: 'chat',
    body: 'ottis, ¿nos ayudas con esto?',
    timestamp: ts,
    fromMe: false,
    ...extra,
  });
  const run = (check, target, expected, build) => {
    let verdict = 'error';
    let ruleId;
    try {
      const d = decide(build(), ruleset);
      verdict = d.verdict;
      ruleId = d.ruleId;
    } catch (e) {
      ruleId = safe(e).slice(0, 120);
    }
    const ok = verdict === expected.verdict && (!expected.ruleId || expected.ruleId === ruleId);
    const row = { check, target, expected: expected.ruleId ? `${expected.verdict} (${expected.ruleId})` : expected.verdict, verdict, ruleId, ok };
    rows.push(row);
    all.push(row);
    return ok;
  };
  const senderFor = (chat) => (chat.type === 'group' ? stranger : chat.waIds[0]);

  for (const chat of directory.chats) {
    if (MONITORED.has(chat.monitoring.mode)) {
      run('wake: named in a monitored chat', chat._id, { verdict: 'allow' }, () => wakeRequest({ msg: msg(chat.waIds[0], senderFor(chat)) }, directory, at));
    } else if (chat.monitoring.mode === 'carlos') {
      run("wake: Carlos in his own chat", chat._id, { verdict: 'allow', ruleId: 'rule:wake.carlos' }, () => wakeRequest({ msg: msg(chat.waIds[0], chat.waIds[0]) }, directory, at));
    }
  }
  const monitored = directory.chats.filter((c) => MONITORED.has(c.monitoring.mode));
  const group = monitored.find((c) => c.type === 'group') ?? monitored[0];
  for (const p of directory.persons.filter((x) => x.excluded)) {
    if (!group) break;
    run('wake: an excluded person writes', p._id, { verdict: 'deny', ruleId: 'rule:wake.excluded-person' }, () => wakeRequest({ msg: msg(group.waIds[0], p.waIds[0]) }, directory, at));
    if (group.type === 'group') {
      const route = directory.routes.find((r) => r.chatId === group._id && r.direction !== 'out');
      if (route) {
        run('relay: from an excluded person', p._id, { verdict: 'deny', ruleId: 'rule:relay.excluded' }, () =>
          relayRequest({ identity: { channel: 'whatsapp', waId: p.waIds[0] }, chat: group._id, session: route.sessionId, online: true, content: { hasSecrets: false } }, directory, at),
        );
      }
    }
  }
  run('wake: a chat Ottis does not know', '(unknown group)', { verdict: 'deny', ruleId: 'rule:wake.not-monitored' }, () =>
    wakeRequest({ msg: msg(freshGroup(), stranger) }, directory, at),
  );
  for (const p of directory.persons.filter((x) => x.doNotContact)) {
    const chat = directory.chats.find((c) => c.personId === p._id);
    run('send: to a do-not-contact person (Carlos in session)', p._id, { verdict: 'deny', ruleId: 'rule:send.do-not-contact' }, () =>
      sendRequest({ identity: { channel: 'session' }, chat: chat ? chat._id : p.waIds[0], ottisRunning: true, content: { hasSecrets: false } }, directory, at),
    );
  }

  const filtered = new Set(rules.filter((r) => r.action === 'relay' && r.enabled && /\.filter$/.test(r._id)).flatMap((r) => (r.when.all ?? []).filter((l) => l.path === 'context.route.id').map((l) => l.value)));
  const before = rows.length;
  let inTotal = 0;
  let inOk = 0;
  let outTotal = 0;
  let outOk = 0;
  for (const route of directory.routes.filter((r) => r.status === 'active')) {
    const chat = directory.chat(route.chatId);
    const session = directory.session(route.sessionId);
    if (!chat || !session) continue;
    if (route.direction !== 'out') {
      inTotal++;
      const sender = senderFor(chat);
      const message = wakeRequest({ msg: msg(chat.waIds[0], sender) }, directory, at).message;
      const expected = filtered.has(route._id) ? { verdict: 'deny', ruleId: rules.find((r) => r.when.all?.some((l) => l.path === 'context.route.id' && l.value === route._id))._id } : { verdict: 'allow', ruleId: 'rule:relay.route-in' };
      if (run(filtered.has(route._id) ? 'relay: incomplete request on a filtered route' : 'relay: inbound route', route._id, expected, () =>
        relayRequest({ identity: { channel: 'whatsapp', waId: sender }, chat: chat._id, session: session._id, online: true, content: { hasSecrets: false }, message }, directory, at),
      )) inOk++;
    }
    if (route.direction !== 'in' && session.kind !== 'ottis') {
      outTotal++;
      if (run('send: outbound route', route._id, { verdict: 'allow', ruleId: 'rule:send.route-out' }, () =>
        sendRequest({ identity: { channel: 'a2a', name: session.name }, chat: chat._id, ottisRunning: true, content: { hasSecrets: false }, carlosActiveInSession: false }, directory, at),
      )) outOk++;
    }
  }
  // Route rows are summarised; only the filtered ones and the misses stay as rows.
  const routeRows = rows.splice(before);
  rows.push(...routeRows.filter((r) => !r.ok || r.check.startsWith('relay: incomplete')));
  summary.push({ check: 'relay: every inbound route', total: inTotal, ok: inOk });
  summary.push({ check: 'send: every outbound route', total: outTotal, ok: outOk });

  const peer = directory.sessions.find((s) => s.kind !== 'ottis' && s.trust === 'internal-session');
  for (const chat of directory.chats.filter((c) => c.monitoring.mode === 'carlos')) {
    if (!peer) break;
    run('send: an internal session reaches Carlos', chat._id, { verdict: 'allow', ruleId: 'rule:send.reach-carlos' }, () =>
      sendRequest({ identity: { channel: 'a2a', name: peer.name }, chat: chat._id, ottisRunning: true, content: { hasSecrets: false }, carlosActiveInSession: false }, directory, at),
    );
  }
  const anyChat = monitored[0];
  if (anyChat) {
    run('send: a peer Ottis does not know', anyChat._id, { verdict: 'ask', ruleId: 'rule:send.needs-ok' }, () =>
      sendRequest({ identity: { channel: 'a2a', name: '(a session not in the directory)' }, chat: anyChat._id, ottisRunning: true, content: { hasSecrets: false }, carlosActiveInSession: false }, directory, at),
    );
  }
  // checks: every check with its verdict (route rows included), for comparing two states.
  return { at, rows, summary, total: all.length, ok: all.filter((r) => r.ok).length, checks: all };
}
