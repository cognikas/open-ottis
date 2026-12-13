// Proposals (docs/phase-2.md §6, §7): a proposed change to one policy document, checked against the current
// state; its review (schema, checks on the merged state, widening flags, the engine's verdicts before and
// after); and the writes its apply sends through the guarded policy writer (db/policy-write.js), with the
// recheck inside that transaction. No database, no clock (time is an input), no randomness. Values are
// returned as stored: the caller masks what it shows.
// A proposal creates or updates an unlocked document; never a delete, never _id, createdAt, updatedAt or locked.
import { createHmac } from 'node:crypto';
import chat from '../model/chat.schema.json' with { type: 'json' };
import person from '../model/person.schema.json' with { type: 'json' };
import session from '../model/session.schema.json' with { type: 'json' };
import route from '../model/route.schema.json' with { type: 'json' };
import rule from '../model/rule.schema.json' with { type: 'json' };
import grant from '../model/grant.schema.json' with { type: 'json' };
import relay from '../model/relay.schema.json' with { type: 'json' };
import settings from '../model/settings.schema.json' with { type: 'json' };
import { defaultRules, validateDoc } from '../rules/index.js';
import { COLLECTIONS } from '../db/collections.js';
import { canonical, fieldDiff, wideningPaths } from '../seed/diff.js';
import { checkState, spotChecks } from '../seed/checks.js';
import { maskText } from '../seed/mask.js';

export const POLICY_COLLECTIONS = Object.freeze(Object.keys(COLLECTIONS));
export const STATUSES = Object.freeze(['pending', 'approved', 'applied', 'refused', 'rejected', 'expired', 'withdrawn']);
/** At most one open proposal per document (migration 0005). */
export const OPEN_STATUSES = Object.freeze(['pending', 'approved']);
export const PENDING_DAYS = 7;
export const REASON_MAX = 1000;
/** Fields a proposal never sets or removes. */
export const FORBIDDEN_FIELDS = Object.freeze(['_id', 'createdAt', 'updatedAt', 'locked']);
/** Fields a proposal never sets in one collection: a relay's content, and the runtime-maintained fields. */
export const FORBIDDEN_BY_COLLECTION = Object.freeze({ relays: Object.freeze(['text', 'summary', 'contentRef']) });
/** Fields the runtime keeps up to date: a proposal never sets them, and the base digest leaves them out. */
export const RUNTIME_MAINTAINED = Object.freeze({ sessions: Object.freeze(['lastSeenAt']) });
/** Free text that reaches a model's prompt: a change to one carries the 'prompt' review flag (not widening). */
export const PROMPT_FIELDS = Object.freeze({
  chats: Object.freeze(['guidance', 'kind']),
  persons: Object.freeze(['role']),
  routes: Object.freeze(['in', 'out']),
  grants: Object.freeze(['scope']),
  settings: Object.freeze(['guidance']),
});

/** Why a proposal is refused. */
export const REFUSAL_CODES = Object.freeze([
  'unknown-collection', // not one of the 8 policy collections
  'bad-id', // the document id does not belong to the collection
  'bad-change', // the change has the wrong shape for the operation
  'forbidden-field', // _id, createdAt, updatedAt, locked, a relay's content, a field the runtime maintains
  'unknown-field', // a field the collection's schema does not have
  'unsafe-key', // a key starting with "$", holding a ".", or a prototype name, or values nested too deep
  'masked-value', // a string holding mask text ("•", a masked id or number): it would overwrite a stored value with its mask
  'hidden-characters', // a string holding control, format (zero-width, bidi, tag), private-use or separator characters
  'not-found', // an update of a document that does not exist
  'exists', // a create of a document that exists
  'locked-rule', // a locked rule (owned by migrations: only the owner in session, through a reviewed commit)
  'stale', // the caller's base is not the document's updatedAt
  'no-op', // the update changes nothing
  'invalid-document', // the result fails its schema
  'checks-failed', // the merged state fails the checks (ruleset, directory, loader) or has new problems
  'changed', // apply: the document changed since the proposal was made
  'already-applied', // apply: this proposal's write has already committed
  'bad-reason', // the reason is empty, too long, or holds control or invisible characters
]);

const SCHEMAS = { chats: chat, persons: person, sessions: session, routes: route, rules: rule, grants: grant, relays: relay, settings };
const FIELDS = Object.fromEntries(Object.entries(SCHEMAS).map(([c, s]) => [c, new Set(Object.keys(s.properties))]));
const PREFIX = { chats: 'chat:', persons: 'person:', sessions: 'session:', routes: 'route:', rules: 'rule:', grants: 'grant:', relays: 'relay:', settings: 'settings:' };
const TIMESTAMPS = ['createdAt', 'updatedAt'];
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9]{0,39}$/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_DEPTH = 12;
const MAX_NODES = 5000;
/** Verdict rows kept in a review. */
const MAX_VERDICT_ROWS = 200;

export const hasField = (collection, field) => FIELDS[collection]?.has(field) === true;

const fieldsOf = (table, collection) => table[collection] ?? [];
const withoutRuntime = (collection, doc) => {
  const skip = fieldsOf(RUNTIME_MAINTAINED, collection);
  return skip.length ? Object.fromEntries(Object.entries(doc).filter(([k]) => !skip.includes(k))) : doc;
};

/**
 * A keyed digest of a stored document (HMAC-SHA256 of its key-sorted JSON, without the runtime-maintained
 * fields). The apply refuses when the digest no longer matches the one recorded with the proposal.
 */
export function docDigest(collection, doc, key) {
  if (!key || key.length < 32) throw new TypeError('docDigest: a key of at least 32 bytes is required');
  return createHmac('sha256', key).update(canonical(withoutRuntime(collection, doc))).digest('hex');
}

// characters that can hide, reorder or fake text: controls (but tab and line feed), format, private use,
// surrogates, unassigned, line and paragraph separators, default-ignorables, and the Braille blank (U+2800)
// (docs/phase-2.md §6). Shared with tools/defs/validate.ts and panel/lib/server/talk.ts
const HIDDEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u;
// the one exception, so emoji pass: one U+FE0E or U+FE0F right after a visible character
const STYLED = /([^\s\p{Z}\p{C}\p{M}])(?:\uFE0E|\uFE0F)/gu;
const ALLOWED_CONTROLS = /[\t\n]/g;
/** True when a string holds a hidden character (tab and line feed are allowed). */
export const hasHiddenCharacters = (s) => HIDDEN.test(s.replace(STYLED, '$1').replace(ALLOWED_CONTROLS, ''));

// mask text: the bullet, a masked id ("<kind>:<slug>~<8 hex>") and a masked number
const MASK_MARK = '\u2022';
const MASKED_ID_FORM = /^[a-z][a-z0-9-]*:[A-Za-z0-9._-]*~[0-9a-f]{8}$/;
const MASKED_PHONE_FORM = /^(\+[0-9]{1,3} )?[*.\u00b7\u2219\u25cf]{3} [*.\u00b7\u2219\u25cf]{3} [0-9]{3}$/;
/** True when a string looks like a masked value. */
export const isMaskText = (s) => s.includes(MASK_MARK) || MASKED_ID_FORM.test(s) || MASKED_PHONE_FORM.test(s);

/** null when the reason is plain text of 1 to 1000 characters; else 'bad-reason'. Tabs and line feeds are allowed. */
export function checkReason(reason) {
  if (typeof reason !== 'string' || reason.trim().length === 0 || reason.length > REASON_MAX) return 'bad-reason';
  return hasHiddenCharacters(reason) ? 'bad-reason' : null;
}

/** The first refusal among the strings of a value (keys included): hidden characters, then mask text. */
function badStrings(value) {
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === 'object')
      for (const [k, x] of Object.entries(v)) {
        strings.push(k);
        walk(x);
      }
  };
  walk(value);
  if (strings.some(hasHiddenCharacters)) return 'hidden-characters';
  if (strings.some(isMaskText)) return 'masked-value';
  return null;
}

/** null when every key in the value is safe for Mongo and for plain objects; else 'unsafe-key'. */
function unsafeKeys(value) {
  let nodes = 0;
  const walk = (v, depth) => {
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) return true;
    if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1));
    if (v !== null && typeof v === 'object') {
      if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return true;
      return Object.entries(v).some(([k, x]) => k.startsWith('$') || k.includes('.') || PROTO_KEYS.has(k) || walk(x, depth + 1));
    }
    return !(v === null || ['string', 'number', 'boolean'].includes(typeof v));
  };
  return walk(value, 0) ? 'unsafe-key' : null;
}

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const refuse = (code, detail) => ({ ok: false, code, ...(detail ? { detail } : {}) });

const collectionForbids = (collection, k) => fieldsOf(FORBIDDEN_BY_COLLECTION, collection).includes(k) || fieldsOf(RUNTIME_MAINTAINED, collection).includes(k);

/** The shape of a change for its operation, and its strings; null when it is fine. */
function checkShape(op, collection, docId, change) {
  if (!isPlain(change)) return refuse('bad-change');
  if (op === 'create') {
    if (Object.keys(change).join() !== 'doc' || !isPlain(change.doc)) return refuse('bad-change');
    for (const [k, v] of Object.entries(change.doc)) {
      if (k === '_id') {
        if (v !== docId) return refuse('bad-id');
        continue;
      }
      if (TIMESTAMPS.includes(k) || collectionForbids(collection, k)) return refuse('forbidden-field', k);
      // a new rule is never locked
      if (k === 'locked' && v !== false) return refuse('forbidden-field', k);
      if (!hasField(collection, k)) return refuse('unknown-field', FIELD_NAME.test(k) ? k : undefined);
    }
    if (unsafeKeys(change.doc)) return refuse('unsafe-key');
    const bad = badStrings(change.doc);
    return bad ? refuse(bad) : null;
  }
  if (op !== 'update') return refuse('bad-change');
  const keys = Object.keys(change);
  if (keys.some((k) => k !== 'set' && k !== 'unset')) return refuse('bad-change');
  const set = change.set ?? {};
  const unset = change.unset ?? [];
  if (!isPlain(set) || !Array.isArray(unset) || unset.some((k) => typeof k !== 'string')) return refuse('bad-change');
  if (Object.keys(set).length + unset.length === 0) return refuse('bad-change', 'empty');
  if (new Set(unset).size !== unset.length) return refuse('bad-change', 'duplicate');
  for (const k of [...Object.keys(set), ...unset]) {
    if (FORBIDDEN_FIELDS.includes(k) || collectionForbids(collection, k)) return refuse('forbidden-field', k);
    if (!FIELD_NAME.test(k)) return refuse('unsafe-key');
    if (!hasField(collection, k)) return refuse('unknown-field', k);
    if (Object.hasOwn(set, k) && unset.includes(k)) return refuse('bad-change', 'set-and-unset');
  }
  if (unsafeKeys(set)) return refuse('unsafe-key');
  const bad = badStrings(set);
  return bad ? refuse(bad) : null;
}

/** The document after the change (timestamps as the schema has them, set to now). */
export function changedDoc(op, collection, docId, change, current, now) {
  let next;
  if (op === 'create') {
    next = { ...structuredClone(change.doc), _id: docId };
    if (collection === 'rules') next.locked = false;
    if (hasField(collection, 'createdAt')) next.createdAt = now;
  } else {
    next = structuredClone(current);
    for (const [k, v] of Object.entries(change.set ?? {})) next[k] = structuredClone(v);
    for (const k of change.unset ?? []) delete next[k];
  }
  if (hasField(collection, 'updatedAt')) next.updatedAt = now;
  return next;
}

const stripTimes = (doc) => Object.fromEntries(Object.entries(doc ?? {}).filter(([k]) => !TIMESTAMPS.includes(k)));

/** The stored state with one document replaced or added (collections as arrays, _id order). */
export function mergeOne(stored, collection, next) {
  const out = {};
  for (const c of new Set([...POLICY_COLLECTIONS, ...Object.keys(stored)])) out[c] = [...(stored[c] ?? [])];
  out[collection] = [...out[collection].filter((d) => d._id !== next._id), next].sort((a, b) => (a._id < b._id ? -1 : a._id > b._id ? 1 : 0));
  return out;
}

const changedKeys = (a, b) => [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].filter((k) => !TIMESTAMPS.includes(k) && canonical(a?.[k]) !== canonical(b?.[k])).sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
const ENDED_GRANT = ['revoked', 'expired', 'superseded'];

/** What the seed's wideningPaths leaves out. Conservative: a change whose direction is not known is flagged. */
export function extraWidening(collection, stored, next) {
  const out = [];
  const was = stored ?? {};
  if (collection === 'chats') {
    if (was.noLeak === true && next.noLeak !== true) out.push('noLeak');
    if (was.replyPolicy === 'ask-first' && next.replyPolicy !== 'ask-first') out.push('replyPolicy');
    if (was.monitoring?.watchOnly === true && next.monitoring?.watchOnly !== true) out.push('monitoring.watchOnly');
    if (was.type !== next.type) out.push('type');
  }
  if (collection === 'persons') {
    if (was.excluded === true && next.excluded !== true) out.push('excluded');
    if (was.doNotContact === true && next.doNotContact !== true) out.push('doNotContact');
  }
  if ((collection === 'persons' || collection === 'sessions') && next.verified != null && canonical(next.verified) !== canonical(was.verified)) out.push('verified');
  // any change to a rule's enabled counts: disabling a deny lets more through, and disabling an allow can let another take over
  if (collection === 'rules' && (was.enabled === true) !== (next.enabled === true)) out.push('enabled');
  if (collection === 'grants') {
    for (const k of changedKeys(was, next)) {
      if (k === 'status' && ENDED_GRANT.includes(next.status)) continue;
      if (k === 'revokedAt' && next.status === 'revoked') continue;
      if (k === 'note') continue;
      out.push(k);
    }
  }
  if (collection === 'routes') {
    for (const k of changedKeys(was, next)) {
      if (k === 'status' && next.status === 'closed') continue;
      if (k === 'closedAt' && next.status === 'closed') continue;
      if (k === 'notifyCarlos' && next.notifyCarlos === true) continue;
      out.push(k);
    }
  }
  if (collection === 'relays') out.push(...changedKeys(was, next));
  return out;
}

/** Widening flags of a change: 'new' for every create; field paths for an update. */
export function widening(op, collection, stored, next) {
  if (op === 'create') return ['new'];
  return [...new Set([...wideningPaths(collection, stored, next), ...extraWidening(collection, stored, next)])].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0));
}

/** The fields of a change that reach a model's prompt: its own review flag. */
export function promptFlags(collection, stored, next) {
  return fieldsOf(PROMPT_FIELDS, collection).filter((k) => canonical(stored?.[k]) !== canonical(next?.[k]));
}

/** True when an update only ends a grant; the problems that fail closed are reported, not held against it. */
export function endsGrantOnly(op, collection, stored, next) {
  return op === 'update' && collection === 'grants' && ENDED_GRANT.includes(next.status) && widening(op, collection, stored, next).length === 0;
}
/** Problems that fail closed. */
const FAIL_CLOSED = new Set(['route-dead-grant', 'monitored-without-grant']);

const lockedIds = (defaults, stored) => new Set([...defaults.filter((r) => r.locked === true).map((r) => r._id), ...(stored.rules ?? []).filter((r) => r.locked === true).map((r) => r._id)]);

/** The engine's verdicts on the spot checks of a state, or an error. */
function verdicts(state, defaults, now) {
  try {
    const r = spotChecks(state, defaults, now);
    return { at: r.at, rows: r.checks.map(({ check, target, verdict, ruleId }) => ({ check, target, verdict, ruleId })) };
  } catch (e) {
    return { error: maskText(String(e?.message ?? e)).slice(0, 200) };
  }
}

/** The verdicts before and after, check by check; only the ones that moved are listed (null on the side that lacks one). */
export function compareVerdicts(before, after) {
  if (before.error || after.error) return { ok: false, error: before.error ?? after.error };
  const key = (r) => `${r.check}\u0000${r.target}`;
  const was = new Map(before.rows.map((r) => [key(r), r]));
  const now = new Map(after.rows.map((r) => [key(r), r]));
  const changed = [];
  for (const k of new Set([...was.keys(), ...now.keys()])) {
    const a = was.get(k);
    const b = now.get(k);
    if (a && b && a.verdict === b.verdict && a.ruleId === b.ruleId) continue;
    const r = a ?? b;
    changed.push({ check: r.check, target: r.target, before: a ? { verdict: a.verdict, ruleId: a.ruleId } : null, after: b ? { verdict: b.verdict, ruleId: b.ruleId } : null });
  }
  changed.sort((x, y) => (x.check < y.check ? -1 : x.check > y.check ? 1 : x.target < y.target ? -1 : 1));
  return { ok: true, at: after.at, total: after.rows.length, changed: changed.slice(0, MAX_VERDICT_ROWS), more: Math.max(0, changed.length - MAX_VERDICT_ROWS) };
}

/** The checks on the merged state: it must pass the ruleset, directory and loader checks and add no directory problem. */
async function mergedChecks(stored, merged, now, endsGrant) {
  const before = await checkState(stored, now);
  const after = await checkState(merged, now);
  const known = new Set(before.problems.map(canonical));
  const fresh = after.problems.filter((p) => !known.has(canonical(p)));
  const failClosed = endsGrant ? fresh.filter((p) => FAIL_CLOSED.has(p.kind)) : [];
  const added = fresh.filter((p) => !failClosed.includes(p));
  return {
    ok: after.ruleset.length === 0 && after.directory.ok && after.loader.ok && added.length === 0,
    ruleset: after.ruleset.map((e) => maskText(e)).slice(0, 20),
    directory: after.directory,
    problems: { added: added.slice(0, 20), existing: before.problems.length, ...(failClosed.length ? { failClosed: failClosed.slice(0, 20) } : {}) },
    loader: after.loader.ok ? { ok: true } : after.loader,
  };
}

/**
 * Checks a proposed change against the current state and computes its review.
 * @param {{op: 'create'|'update', collection: string, docId: string, change: object, base?: string|null}} input
 *   base: optional; when given, it must be the document's updatedAt (null: none), or 'stale'
 * @param {Record<string, object[]>} stored  every policy collection, as stored
 * @param {{now: string, digestKey: Uint8Array|string, defaults?: object[]}} opts
 * @returns {Promise<{ok: false, code: string, detail?: string, review?: object} | {ok: true, current: object|null, next: object,
 *   base: string|null, baseDigest: string|null, review: object}>}
 *   review: {at, schema, checks, widening, prompt, diff, verdicts}; diff holds values, the stored copy should keep paths only (reviewForStorage)
 */
export async function checkProposal(input, stored, opts) {
  const { now, digestKey } = opts;
  const defaults = opts.defaults ?? defaultRules();
  const { op, collection, docId, change } = input ?? {};
  if (!POLICY_COLLECTIONS.includes(collection)) return refuse('unknown-collection');
  if (typeof docId !== 'string' || !docId.startsWith(PREFIX[collection]) || docId.length > 200) return refuse('bad-id');
  if (op !== 'create' && op !== 'update') return refuse('bad-change');
  const shape = checkShape(op, collection, docId, change);
  if (shape) return shape;
  if (collection === 'rules' && lockedIds(defaults, stored).has(docId)) return refuse('locked-rule');
  const current = (stored[collection] ?? []).find((d) => d._id === docId) ?? null;
  if (op === 'create' && current) return refuse('exists');
  if (op === 'update' && !current) return refuse('not-found');
  const base = current ? (current.updatedAt ?? null) : null;
  if (input.base !== undefined && input.base !== base) return refuse('stale');
  const next = changedDoc(op, collection, docId, change, current, now);
  if (op === 'update' && canonical(stripTimes(next)) === canonical(stripTimes(current))) return refuse('no-op');
  const errors = validateDoc(COLLECTIONS[collection], next);
  if (errors.length) return refuse('invalid-document', maskText(errors.slice(0, 5).join('; ')).slice(0, 300));
  const merged = mergeOne(stored, collection, next);
  const checks = await mergedChecks(stored, merged, now, endsGrantOnly(op, collection, current, next));
  const review = {
    at: now,
    schema: { ok: true },
    checks,
    widening: widening(op, collection, current, next),
    prompt: promptFlags(collection, current, next),
    diff: fieldDiff(current ? stripTimes(current) : {}, stripTimes(next)),
    verdicts: compareVerdicts(verdicts(stored, defaults, now), verdicts(merged, defaults, now)),
  };
  if (!checks.ok) return { ...refuse('checks-failed'), review: reviewForStorage(review) };
  return { ok: true, current, next, base, baseDigest: current ? docDigest(collection, current, digestKey) : null, review };
}

/** A review as a proposal stores it: the diff by path only. */
export function reviewForStorage(review) {
  return { ...review, diff: (review.diff ?? []).map((d) => ({ path: d.path })) };
}

/** The writes of an apply, as db/policy-write.js compares them: a create inserts on _id only; an update matches _id and the updatedAt read. */
export function applyOps(proposal, current, now) {
  const { op, collection, docId, change } = proposal;
  if (op === 'create') {
    const doc = changedDoc('create', collection, docId, change, null, now);
    return { [collection]: [{ id: docId, filter: { _id: docId }, update: { $setOnInsert: doc }, upsert: true }] };
  }
  const set = { ...structuredClone(change.set ?? {}), ...(hasField(collection, 'updatedAt') ? { updatedAt: now } : {}) };
  const update = {};
  if (Object.keys(set).length) update.$set = set;
  if ((change.unset ?? []).length) update.$unset = Object.fromEntries(change.unset.map((k) => [k, '']));
  const read = current.updatedAt;
  return { [collection]: [{ id: docId, filter: { _id: docId, updatedAt: read === undefined ? { $exists: false } : read }, update, upsert: false }] };
}

/**
 * The apply's decision on what the transaction reads (db/policy-write.js recheck): refused when already
 * applied, the document is gone or changed, or a creation check fails now; else the writes.
 * @returns {Promise<{ops: object, blockers: string[], widening?: string[]}>}
 */
export async function recheckApply(proposal, stored, ctx, opts) {
  if (ctx?.applied === true) return { ops: {}, blockers: ['already-applied'] };
  const current = (stored[proposal.collection] ?? []).find((d) => d._id === proposal.docId) ?? null;
  if (proposal.op === 'update') {
    if (!current) return { ops: {}, blockers: ['not-found'] };
    if ((current.updatedAt ?? null) !== proposal.base || docDigest(proposal.collection, current, opts.digestKey) !== proposal.baseDigest) return { ops: {}, blockers: ['changed'] };
  } else if (current) return { ops: {}, blockers: ['exists'] };
  const r = await checkProposal({ op: proposal.op, collection: proposal.collection, docId: proposal.docId, change: proposal.change }, stored, opts);
  if (!r.ok) return { ops: {}, blockers: [r.code] };
  return { ops: applyOps(proposal, current, opts.now), blockers: [], widening: r.review.widening };
}
