// Compares a planned seed with the database by _id and prepares the writes. Pure. Only SEED_OWNED
// fields are updated; RUNTIME_FIELDS are set on insert only; grants, routes and relays are
// insert-only; a restrictive stored value is never relaxed; nothing is deleted (stale is reported).
import { byId } from './util.js';

const TIMESTAMPS = new Set(['createdAt', 'updatedAt']);

/** Collections the seed only inserts into: their documents carry runtime state from the first day. */
export const INSERT_ONLY = Object.freeze(['grants', 'routes', 'relays']);

/** Fields the runtime changes: written on insert only. */
export const RUNTIME_FIELDS = Object.freeze({
  chats: [],
  persons: ['verified'],
  sessions: ['verified', 'lastSeenAt'],
  rules: ['enabled'],
  settings: [],
  grants: ['status', 'revokedAt'],
  routes: ['status', 'closedAt'],
  relays: ['status', 'decision', 'heldUntil', 'closedAt'],
});

/** Fields the seed may update on a stored document (insert-only collections: none). */
export const SEED_OWNED = Object.freeze({
  chats: ['name', 'type', 'waIds', 'personId', 'kind', 'language', 'monitoring', 'replyPolicy', 'noLeak', 'signature', 'guidance'],
  persons: ['name', 'waIds', 'phones', 'role', 'language', 'trust', 'excluded', 'doNotContact'],
  sessions: ['name', 'aliases', 'kind', 'trust', 'repo'],
  rules: ['action', 'priority', 'effect', 'when', 'reason', 'description', 'obligations', 'locked', 'source'],
  settings: ['timezone', 'ottis', 'limits', 'batching', 'followUpWindowSec', 'retentionDays', 'morningBrief', 'triage', 'guidance'],
  grants: [],
  routes: [],
  relays: [],
});

/** Restrictive values a re-run never relaxes on a stored document: field -> is-restrictive. */
const STICKY = {
  chats: { noLeak: (v) => v === true, replyPolicy: (v) => v === 'ask-first' },
  persons: { excluded: (v) => v === true, doNotContact: (v) => v === true },
};

/** Key-sorted JSON of a value (undefined keys dropped, Dates and driver types by their JSON form). */
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  // A Date or driver type has no own keys: compare its JSON form.
  if (v && typeof v === 'object' && ![Object.prototype, null].includes(Object.getPrototypeOf(v))) return JSON.stringify(v);
  if (v && typeof v === 'object') return `{${Object.keys(v).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)).filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

const strip = (doc) => Object.fromEntries(Object.entries(doc ?? {}).filter(([k]) => !TIMESTAMPS.has(k)));

/** True when two documents are equal apart from their timestamps (key order ignored). */
export const sameDoc = (a, b) => canonical(strip(a)) === canonical(strip(b));

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Field-level differences, as dot paths ([n] for array items).
 * @returns {{path: string, before: unknown, after: unknown}[]}  before/after undefined = absent
 */
export function fieldDiff(before, after, path = '') {
  if (canonical(before) === canonical(after)) return [];
  if (isPlain(before) && isPlain(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
    return keys.flatMap((k) => (path === '' && TIMESTAMPS.has(k) ? [] : fieldDiff(before[k], after[k], path ? `${path}.${k}` : k)));
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    return before.flatMap((b, i) => fieldDiff(b, after[i], `${path}[${i}]`));
  }
  return [{ path: path || '(document)', before, after }];
}

const pick = (doc, keys) => Object.fromEntries(keys.filter((k) => doc?.[k] !== undefined).map((k) => [k, doc[k]]));

/**
 * The update of a stored document towards a planned one: owned fields only, restrictive values kept.
 * @returns {{next: object, set: object, unset: string[], kept: string[]}}
 */
export function ownedUpdate(collection, stored, planned) {
  const next = structuredClone(stored);
  const set = {};
  const unset = [];
  const kept = [];
  const sticky = STICKY[collection] ?? {};
  for (const k of SEED_OWNED[collection] ?? []) {
    let want = planned[k];
    if (sticky[k]?.(stored[k]) && !sticky[k](want)) {
      kept.push(k);
      continue;
    }
    if (collection === 'chats' && k === 'monitoring' && isPlain(want) && stored.monitoring?.watchOnly === true && want.watchOnly !== true) {
      want = { ...want, watchOnly: true };
      kept.push('monitoring.watchOnly');
    }
    if (want === undefined) {
      if (stored[k] !== undefined) {
        unset.push(k);
        delete next[k];
      }
    } else if (canonical(want) !== canonical(stored[k])) {
      set[k] = structuredClone(want);
      next[k] = structuredClone(want);
    }
  }
  return { next, set, unset, kept };
}

const TRUST_RANK = { external: 0, 'allowlisted-person': 1, 'internal-session': 1, 'carlos-whatsapp': 2 };
// carlos is above pass-all: it needs no grant.
const MODE_RANK = { off: 0, 'address-gated': 1, 'pass-all': 2, carlos: 3 };
const GRANTED_MODES = ['address-gated', 'pass-all'];
// Only enforce applies rule:deliver.triage-skip; shadow and off let the message through.
const TRIAGE_RANK = { enforce: 0, shadow: 1, off: 1 };
/** Settings fields that cannot widen access (text for Ottis only); every other change is flagged. */
const SETTINGS_INERT = ['guidance'];
/** The engine's verdicts, narrowest first (rules/engine.js). An unknown effect counts as the widest. */
const EFFECT_RANK = { deny: 0, ask: 1, allow: 2 };
const effectRank = (r) => EFFECT_RANK[r.effect] ?? 2;
/** Every name the directory finds a session by (rules/directory.js, sessionByName). */
const sessionNames = (s) => [s.name, ...(s.aliases ?? [])].filter((n) => typeof n === 'string');

/**
 * Changes to a stored document that would widen access (they block --write): paths. Conservative
 * where the direction is unclear: any change to a rule's filter or action is widening.
 */
export function wideningPaths(collection, stored, next) {
  const out = [];
  if (collection === 'chats') {
    const [m, was] = [next.monitoring ?? {}, stored.monitoring ?? {}];
    if ((MODE_RANK[m.mode] ?? 3) > (MODE_RANK[was.mode] ?? 0)) out.push('monitoring.mode');
    // A granted mode holds while its grant is active.
    if (GRANTED_MODES.includes(m.mode) && m.grantId !== was.grantId) out.push('monitoring.grantId');
    if ((TRIAGE_RANK[m.triage] ?? 1) > (TRIAGE_RANK[was.triage] ?? 0)) out.push('monitoring.triage');
    if (capWidened(was.rateCap, m.rateCap)) out.push('monitoring.rateCap');
    // Added or removed ids change the chat's noLeak and reply policy.
    if (!sameSet(next.waIds, stored.waIds)) out.push('waIds');
    // The chat's person gives target.person (rules/routing.js).
    if (next.personId !== stored.personId) out.push('personId');
  }
  if (collection === 'persons' || collection === 'sessions') {
    if ((TRUST_RANK[next.trust] ?? 0) > (TRUST_RANK[stored.trust] ?? 0)) out.push('trust');
  }
  if (collection === 'persons') {
    const added = (next.waIds ?? []).some((w) => !(stored.waIds ?? []).includes(w));
    // An id dropped from an excluded or do-not-contact person is no longer covered by those rules.
    const guarded = stored.excluded === true || stored.doNotContact === true;
    const removed = (stored.waIds ?? []).some((w) => !(next.waIds ?? []).includes(w));
    if (added || (guarded && removed)) out.push('waIds');
  }
  if (collection === 'sessions') {
    // A new name or alias is one more string that resolves to this session's trust.
    const known = sessionNames(stored);
    if (typeof next.name === 'string' && !known.includes(next.name)) out.push('name');
    if ((next.aliases ?? []).some((a) => !known.includes(a))) out.push('aliases');
    // Only 'ottis' is read (rules/trust.js): an a2a caller may not claim it.
    if (next.kind !== stored.kind && (next.kind === 'ottis' || stored.kind === 'ottis')) out.push('kind');
  }
  if (collection === 'rules') {
    if (effectRank(next) > effectRank(stored)) out.push('effect');
    if (canonical(next.when) !== canonical(stored.when)) out.push('when');
    if (next.action !== stored.action) out.push('action');
    // Priority: only a deny that rises narrows; any other move can widen.
    const p = (r) => (Number.isInteger(r.priority) ? r.priority : 0);
    if (p(next) !== p(stored) && !(next.effect === 'deny' && stored.effect === 'deny' && p(next) > p(stored))) out.push('priority');
    if (stored.locked === true && next.locked !== true) out.push('locked');
    if (next.effect !== 'deny') {
      const kept = new Set((next.obligations ?? []).map(canonical));
      if ((stored.obligations ?? []).some((o) => !kept.has(canonical(o)))) out.push('obligations');
    }
  }
  if (collection === 'settings') {
    // One document that moves every rule: any change but the inert ones is flagged.
    for (const k of SEED_OWNED.settings) if (!SETTINGS_INERT.includes(k) && canonical(next[k]) !== canonical(stored[k])) out.push(k);
  }
  return out;
}

const sameSet = (a, b) => canonical([...new Set(a ?? [])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) === canonical([...new Set(b ?? [])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0)));

/** A rate cap that lets more through: removed, exempted from the global cap, higher maxima or a shorter window. */
function capWidened(was, cap) {
  if (!was) return cap?.exemptFromGlobal === true;
  if (!cap) return true;
  return (cap.exemptFromGlobal === true && was.exemptFromGlobal !== true) || cap.chatMax > was.chatMax || cap.senderMax > was.senderMax || cap.windowSec < was.windowSec;
}

/** True when two sets of writes (writeOps) are the same, key order ignored. */
export const sameWrites = (a, b) => canonical(a) === canonical(b);

/**
 * @param {Record<string, object[]>} planned  collection -> planned docs
 * @param {Record<string, object[]>} stored   collection -> docs in the database
 * @param {{owned?: Set<string>}} [opts]  ids written by someone else (the locked rules): owned, never stale
 * @returns {Record<string, {new: object[], changed: {doc, stored, next, diff, set, unset, kept, widening}[],
 *   kept: {doc, stored, diff}[], unchanged: string[], stale: string[], owned: string[]}>}
 */
export function compareWithStored(planned, stored, opts = {}) {
  const owned = opts.owned ?? new Set();
  const out = {};
  for (const collection of Object.keys(planned)) {
    const have = new Map((stored[collection] ?? []).map((d) => [d._id, d]));
    const want = new Set();
    const r = { new: [], changed: [], kept: [], unchanged: [], stale: [], owned: [] };
    for (const doc of [...planned[collection]].sort(byId)) {
      want.add(doc._id);
      const cur = have.get(doc._id);
      if (!cur) r.new.push(doc);
      else if (INSERT_ONLY.includes(collection)) {
        const diff = fieldDiff(cur, doc);
        if (diff.length) r.kept.push({ doc, stored: cur, diff });
        else r.unchanged.push(doc._id);
      } else {
        const u = ownedUpdate(collection, cur, doc);
        const keys = SEED_OWNED[collection] ?? [];
        const diff = fieldDiff(pick(cur, keys), pick(u.next, keys));
        if (!diff.length) r.unchanged.push(doc._id);
        else r.changed.push({ doc, stored: cur, ...u, diff, widening: wideningPaths(collection, cur, u.next) });
      }
    }
    for (const id of [...have.keys()].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))) {
      if (want.has(id)) continue;
      (owned.has(id) ? r.owned : r.stale).push(id);
    }
    out[collection] = r;
  }
  return out;
}

/**
 * The writes --write sends, per collection, in _id order. New: an upsert with $setOnInsert only.
 * Changed (never insert-only): $set of the differing owned fields plus updatedAt, $unset of dropped
 * ones; the filter holds the updatedAt that was read.
 * @returns {Record<string, {id: string, filter: object, update: object, upsert: boolean}[]>}
 */
export function writeOps(comparison, now) {
  const out = {};
  for (const [collection, r] of Object.entries(comparison)) {
    const ops = r.new.map((doc) => ({ id: doc._id, filter: { _id: doc._id }, update: { $setOnInsert: structuredClone(doc) }, upsert: true }));
    if (!INSERT_ONLY.includes(collection)) {
      for (const c of r.changed) {
        const update = { $set: { ...structuredClone(c.set), updatedAt: now } };
        if (c.unset.length) update.$unset = Object.fromEntries(c.unset.map((k) => [k, '']));
        const read = c.stored.updatedAt;
        const filter = { _id: c.doc._id, updatedAt: read === undefined ? { $exists: false } : structuredClone(read) };
        ops.push({ id: c.doc._id, filter, update, upsert: false });
      }
    }
    out[collection] = ops.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  return out;
}

/**
 * The database as it would be after writeOps, for the checks before anything is written.
 * @returns {Record<string, object[]>}
 */
export function mergeState(stored, comparison, now) {
  const out = {};
  for (const collection of new Set([...Object.keys(stored), ...Object.keys(comparison)])) {
    const map = new Map((stored[collection] ?? []).map((d) => [d._id, structuredClone(d)]));
    const r = comparison[collection];
    if (r) {
      for (const doc of r.new) map.set(doc._id, structuredClone(doc));
      if (!INSERT_ONLY.includes(collection)) for (const c of r.changed) map.set(c.doc._id, { ...structuredClone(c.next), updatedAt: now });
    }
    out[collection] = [...map.values()].sort(byId);
  }
  return out;
}
