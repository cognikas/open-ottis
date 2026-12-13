// planSeed(sources, {defaults, now?}) -> {docs, warnings, provenance}: today's files mapped onto the
// model (docs/phase-1.md §8). Pure and deterministic (`now` only feeds an informational warning).
//   sources.config  config-ottis.json; sources.routes  chat-map-routes.json
//   sources.manual  seed/manual.local.json (optional): what only the memory notes know
//   defaults        the default rules (defaultRules())
// When unsure it takes the more restrictive reading; anything that could widen access is a blocking
// warning. Warnings are {code, severity, id, detail}; the CLI prints the code only.
import { maskText } from './mask.js';
import {
  baseName,
  byId,
  cusOf,
  digits,
  grantFromProse,
  isGroupId,
  localYmd,
  parseManualTime,
  parseNumber,
  slugify,
  slugPool,
} from './util.js';

export const COLLECTIONS = Object.freeze(['chats', 'persons', 'sessions', 'routes', 'grants', 'rules', 'relays', 'settings']);

/** Warning codes that block --write: each one could otherwise widen access or hit the wrong chat. */
export const BLOCKING_CODES = Object.freeze([
  'carlos-id-unexpected', // an id or number of the owner's that carlos.expectedNumbers does not list
  'dnc-unresolved', // a do-not-contact entry that matches no person
  'filter-duplicate', // two filters on one chat -> session route: neither may be dropped, so it is not seeded
  'filter-unresolved', // a route filter that cannot be built in full: its route is not seeded
  'manual-dates-missing', // no defaultYear or undatedAt in the manual file
  'mode-mismatch', // a chat whose ids are not all allowlisted the same way
  'monitor-off-unresolved', // a monitorGrants off that does not land on its chat: the chat would stay monitored
  'name-ambiguous', // a manual reference to a name that more than one entry carries
  'noleak-unresolved', // a no-leak, ask-first or watch-only override that matches no chat
  'person-partly-excluded', // a mapped person with an excluded id: nothing for them is seeded
  'route-number-unmapped', // a route on a person with several numbers, without the number
  'session-trust-unknown', // a session with no explicit trust in the manual file
  'timezone-assumed', // no timezone in the manual file
  'valid-until-unreadable', // a grant end that cannot be read: the grant is not seeded
  'wa-id-unpaired', // a WhatsApp id that matches none of its person's numbers: dropped
]);
const BLOCKING = new Set(BLOCKING_CODES);

const DIRECTIONS = new Set(['in', 'out', 'both']);
const MONITORED = new Set(['address-gated', 'pass-all']);
const TRUSTS = new Set(['internal-session', 'external']);
const LANGUAGE_CODES = { es: 'Spanish', en: 'English', pt: 'Portuguese' };
const PLACEHOLDER_WORDS = "(placeholder) Carlos's words for this grant are not recorded in the sources; confirm them with Carlos.";
const PLACEHOLDER_TEXT = '(placeholder) Not recorded in chat-map-routes.json; confirm with Carlos.';
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;
// Used only when the manual file does not say.
const FALLBACK_YEAR = 2026;
const FALLBACK_UNDATED = '2026-12-04 00:00';

const has = (obj, key) => !!obj && typeof obj === 'object' && Object.hasOwn(obj, key);
const unique = (list) => [...new Set(list)];
const cap = (s, n) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n - 1)}…` : s);
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

/** A deep copy without undefined values: absent keys are omitted, never written as undefined. */
function prune(v) {
  if (Array.isArray(v)) return v.map(prune);
  if (isObject(v)) return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, prune(x)]));
  return v;
}

/**
 * @param {{config: object, routes: object, manual?: object}} sources
 * @param {{defaults: object[], now?: string}} options
 * @returns {{docs: Record<string, object[]>, warnings: {code: string, severity: 'info'|'blocking', id: string|null, detail: string}[], provenance: Record<string, string>}}
 */
export function planSeed(sources, options) {
  const { now, defaults } = options ?? {};
  if (now !== undefined && (typeof now !== 'string' || !ISO_RE.test(now) || Number.isNaN(Date.parse(now)))) throw new TypeError('planSeed: options.now, when given, must be an ISO-8601 UTC time');
  if (!Array.isArray(defaults) || !defaults.length) throw new TypeError('planSeed: options.defaults must be the default rules');
  const config = sources?.config;
  const routesFile = sources?.routes;
  if (!isObject(config)) throw new TypeError('planSeed: sources.config must be the parsed config-ottis.json');
  if (!isObject(routesFile)) throw new TypeError('planSeed: sources.routes must be the parsed chat-map-routes.json');
  if (!isObject(routesFile.carlos) || !Array.isArray(routesFile.carlos.ids)) throw new TypeError('planSeed: chat-map-routes.json has no carlos entry');
  const manual = structuredClone(isObject(sources.manual) ? sources.manual : {});

  const warnings = [];
  const warn = (code, id = null, detail = '', severity = BLOCKING.has(code) ? 'blocking' : 'info') => warnings.push({ code, severity, id, detail: maskText(String(detail)) });
  const provenance = {};
  const from = (id, text) => {
    provenance[id] = provenance[id] ? `${provenance[id]}; ${text}` : text;
  };

  // ---- time: the timezone, the year of "d/m" dates and the date of undated items --------------
  const tz = typeof manual.settings?.timezone === 'string' && manual.settings.timezone ? manual.settings.timezone : 'Etc/UTC';
  if (tz === 'Etc/UTC' && !manual.settings?.timezone) warn('timezone-assumed', 'settings:main', 'No timezone in the manual file; times are read as UTC.');
  const time = (value) => parseManualTime(value, tz);
  const year = Number.isInteger(manual.defaultYear) && manual.defaultYear >= 2000 && manual.defaultYear <= 2100 ? manual.defaultYear : null;
  const undatedAt = time(manual.undatedAt);
  if (year === null || !undatedAt) {
    warn('manual-dates-missing', 'settings:main', `The manual file needs defaultYear (the year of "d/m" dates) and undatedAt (the date of undated items); ${FALLBACK_YEAR} and ${FALLBACK_UNDATED} are used meanwhile.`);
  }
  const YEAR = year ?? FALLBACK_YEAR;
  const UNDATED = undatedAt ?? parseManualTime(FALLBACK_UNDATED, tz);
  const STAMP = UNDATED; // createdAt/updatedAt of documents with no date of their own

  const allowed = isObject(config.allowedChats) ? config.allowedChats : {};
  const passAll = isObject(config.passAllChats) ? config.passAllChats : {};
  const alert = isObject(config.alertChats) ? config.alertChats : {};
  const watchOnly = isObject(config.watchOnlyChats) ? config.watchOnlyChats : {};
  const limits = isObject(config.chatLimits) ? config.chatLimits : {};
  const triageCfg = isObject(config.localTriage) ? config.localTriage : {};
  const enforce = new Set(list(triageCfg.enforceChats));
  const triageNotes = isObject(triageCfg.notes) ? triageCfg.notes : {};
  // Most specific description first: it tells two numbers of one person apart.
  const descOf = (id) => allowed[id] ?? alert[id] ?? passAll[id] ?? null;

  // A name with 7 or more digits would put a number in the id: a tiny hash replaces the digits.
  const numbered = (kind) => (slug) => warn('slug-number', `${kind}:${slug}`, 'The name holds 7 or more digits (maybe a phone number); the id uses a short hash instead.');
  const chatSlug = slugPool('chat', numbered('chat'));
  const personSlug = slugPool('person', numbered('person'));
  const sessionSlug = slugPool('session', numbered('session'));
  const grantSlug = slugPool('grant', numbered('grant'));
  personSlug('carlos'); // the owner is person:carlos

  const chats = [];
  const persons = [];
  const sessions = [];
  const routes = [];
  const grants = [];
  const rules = [];
  const relays = [];

  // ---- excluded people: waIds only ------------------------------------------------------------
  const excludedGroups = [];
  for (const [waId, desc] of Object.entries(isObject(config.excludedPeople) ? config.excludedPeople : {})) {
    const g = excludedGroups.find((x) => x.desc === desc);
    if (g) g.waIds.push(waId);
    else excludedGroups.push({ desc, waIds: [waId] });
  }
  const excludedIds = new Set();
  excludedGroups.forEach((g, i) => {
    const slug = personSlug(`excluded-${i + 1}`);
    const waIds = unique(g.waIds).filter((w) => !isGroupId(w));
    if (waIds.length !== g.waIds.length) warn('excluded-group-id', `person:${slug}`, 'A group id in excludedPeople was dropped (a person has DM ids only).');
    for (const w of waIds) excludedIds.add(w);
    persons.push({ _id: `person:${slug}`, waIds, trust: 'external', excluded: true, createdAt: STAMP, updatedAt: STAMP });
    from(`person:${slug}`, 'config-ottis.json excludedPeople (waIds only)');
  });

  // Chat-map entries left out entirely (a person with an excluded id): never named.
  const suppressedNames = new Set();
  const suppressedIds = new Set();
  let suppressedRefs = 0;

  // ---- one chat per number --------------------------------------------------------------------
  /** Splits a DM entry's ids by number; an id that matches no number is dropped (wa-id-unpaired). */
  function splitByNumber(ids, numbers, who) {
    for (const n of numbers) if (!n.phone) warn('number-unreadable', null, `A number of ${who} could not be read.`);
    const valid = numbers.filter((n) => n.phone);
    if (valid.length <= 1) return [{ number: valid[0] ?? null, waIds: ids }];
    const parts = valid.map((n, i) => ({ number: { ...n, label: n.label ?? `number ${i + 1}` }, waIds: [] }));
    if (valid.some((n) => !n.label)) warn('number-label-missing', null, `A number of ${who} has no label; "number N" is used.`);
    const partOf = (id) => parts.find((p) => p.waIds.includes(id));
    let unplaced = 0;
    for (const id of ids.filter((x) => x.endsWith('@c.us'))) {
      const p = parts.find((x) => digits(x.number.phone) === id.slice(0, id.indexOf('@')));
      if (p) p.waIds.push(id);
      else unplaced++;
    }
    for (const id of ids.filter((x) => !x.endsWith('@c.us'))) {
      const d = descOf(id);
      const byDesc = d === null ? [] : unique(parts.filter((p) => p.waIds.some((c) => descOf(c) === d)));
      const p = byDesc.length === 1 ? byDesc[0] : partOf(ids[ids.indexOf(id) + 1]) ?? null;
      if (p) p.waIds.push(id);
      else unplaced++;
    }
    if (unplaced) warn('wa-id-unpaired', null, `${unplaced} id(s) of ${who} match none of the numbers; they are not seeded. Say in the manual file which number they belong to, or fix the chat map.`);
    const order = (id) => ids.indexOf(id);
    for (const p of parts) p.waIds.sort((a, b) => order(a) - order(b));
    return parts.filter((p) => {
      if (p.waIds.length) return true;
      warn('number-without-id', null, `${who} (${p.number.label}) has no WhatsApp id; no chat for it.`);
      return false;
    });
  }

  const normLanguage = (l) => (typeof l === 'string' && l.trim() ? cap(LANGUAGE_CODES[l.trim().toLowerCase()] ?? l.trim(), 100) : undefined);
  const entries = []; // {name, kind: 'group'|'dm'|'carlos', chats: [{chat, label}], person, entry?}

  function addPerson({ id, name, slugName, waIds, phones, role, language, trust }) {
    const _id = id ?? `person:${personSlug(slugName)}`;
    const p = {
      _id,
      name: name ? cap(name, 200) : undefined,
      waIds: unique(waIds).filter((w) => !isGroupId(w) && !excludedIds.has(w)),
      phones: phones?.length ? unique(phones) : undefined,
      role: role ? cap(role, 200) : undefined,
      language,
      trust,
      excluded: false,
      createdAt: STAMP,
      updatedAt: STAMP,
    };
    persons.push(p);
    return p;
  }

  function addChat({ name, slugName, type, waIds, personId, kind, language, guidance, source }) {
    const id = `chat:${chatSlug(slugName)}`;
    if (!slugify(slugName)) warn('slug-fallback', id, `The name of ${name} has no letters or digits; a generic id is used.`);
    const chat = {
      _id: id,
      name: cap(name, 200),
      type,
      waIds: unique(waIds).filter((w) => !excludedIds.has(w)),
      personId,
      kind: kind ? cap(kind, 200) : undefined,
      language,
      monitoring: { mode: 'off', watchOnly: false, triage: 'off' },
      replyPolicy: 'answer-addressed',
      guidance: list(guidance).filter((g) => typeof g === 'string' && g.trim()).map((g) => cap(g, 1000)),
      createdAt: STAMP,
      updatedAt: STAMP,
    };
    chats.push(chat);
    from(id, source);
    return chat;
  }

  // ---- the owner: only the ids and numbers carlos.expectedNumbers lists -------------------------
  const carlosName = typeof manual.carlos?.name === 'string' && manual.carlos.name.trim() ? manual.carlos.name.trim() : 'Carlos';
  const expected = list(manual.carlos?.expectedNumbers).filter((s) => typeof s === 'string' && s.trim());
  const expectedIds = new Set(expected.filter((s) => s.includes('@')).map((s) => s.trim()));
  const expectedDigits = new Set(expected.filter((s) => !s.includes('@')).map((s) => digits(s)).filter((d) => d.length >= 7));
  const isExpectedId = (id) => !excludedIds.has(id) && (expectedIds.has(id) || (id.endsWith('@c.us') && expectedDigits.has(id.slice(0, id.indexOf('@')))));
  const unexpected = (what) => warn('carlos-id-unexpected', null, `${what} is not in carlos.expectedNumbers: it does not get trust carlos-whatsapp and is not seeded. Add it to the list if it is Carlos's.`);
  const carlosIds = unique(list(routesFile.carlos.ids).filter((s) => typeof s === 'string')).filter((id) => {
    if (isExpectedId(id)) return true;
    unexpected(`A Carlos id on the chat map (${id})`);
    return false;
  });
  const carlosNumbers = list(routesFile.carlos.numbers)
    .map((s) => parseNumber(s))
    .filter((n) => {
      if (n.phone && expectedDigits.has(digits(n.phone))) return true;
      unexpected(`A Carlos number on the chat map (${n.phone ?? 'unreadable'})`);
      return false;
    });
  for (const id of Object.keys(alert)) if (!isExpectedId(id)) unexpected(`An alertChats id (${id})`);
  const carlosParts = carlosIds.length ? splitByNumber(carlosIds, carlosNumbers, carlosName) : [];
  const carlos = addPerson({
    id: 'person:carlos',
    name: carlosName,
    waIds: carlosParts.flatMap((p) => p.waIds),
    phones: carlosParts.map((p) => p.number?.phone).filter(Boolean),
    trust: 'carlos-whatsapp',
  });
  from(carlos._id, 'chat-map-routes.json carlos; manual: carlos.expectedNumbers');
  const carlosChats = carlosParts.map((part) => {
    const label = part.number?.label;
    const chat = addChat({
      name: label ? `${carlosName} (${label})` : carlosName,
      slugName: label ? `carlos ${label}` : 'carlos',
      type: 'dm',
      waIds: part.waIds,
      personId: carlos._id,
      source: 'chat-map-routes.json carlos; config-ottis.json alertChats',
    });
    chat.monitoring.mode = 'carlos';
    for (const w of chat.waIds) if (!has(alert, w)) warn('carlos-id-not-alert', chat._id, "One of Carlos's ids is not in alertChats; it is seeded as his chat anyway (it is in carlos.expectedNumbers).");
    return { chat, label };
  });
  entries.push({ name: carlosName, kind: 'carlos', chats: carlosChats, person: carlos });

  // ---- the chat map's entries -----------------------------------------------------------------
  for (const entry of list(routesFile.chats)) {
    if (!isObject(entry) || typeof entry.name !== 'string') {
      warn('map-entry-unreadable', null, 'A chat-map entry has no name; skipped.');
      continue;
    }
    const type = entry.type === 'group' ? 'group' : entry.type === 'dm' || entry.type === 'dm-unmonitored' ? 'dm' : null;
    if (!type) {
      warn('chat-type-unknown', null, `${entry.name}: type ${entry.type} is not group, dm or dm-unmonitored; skipped.`);
      continue;
    }
    const ids = unique((list(entry.ids).length ? entry.ids : [entry.id]).filter((x) => typeof x === 'string' && x));
    if (ids.some((id) => excludedIds.has(id))) {
      // Never named.
      warn('person-partly-excluded', null, 'A chat-map entry shares a WhatsApp id with an excluded person. Nothing for it is seeded (no person, chat, route or grant); Carlos decides in the sources which it is.');
      suppressedNames.add(entry.name);
      for (const id of ids) suppressedIds.add(id);
      continue;
    }
    const language = normLanguage(entry.language);
    if (type === 'group') {
      const chat = addChat({ name: entry.name, slugName: baseName(entry.name), type, waIds: ids, kind: entry.kind, language, guidance: entry.rules, source: 'chat-map-routes.json' });
      entries.push({ name: entry.name, kind: 'group', chats: [{ chat, label: null }], person: null, entry });
      continue;
    }
    const parts = splitByNumber(ids, list(entry.numbers).map((s) => parseNumber(s)), entry.name);
    const person = addPerson({
      name: entry.name,
      slugName: baseName(entry.name),
      waIds: parts.flatMap((p) => p.waIds),
      phones: parts.map((p) => p.number?.phone).filter(Boolean),
      role: entry.role,
      language,
      trust: 'external',
    });
    from(person._id, 'chat-map-routes.json');
    const mine = parts.map((part) => {
      const label = parts.length > 1 ? part.number.label : null;
      const chat = addChat({
        name: label ? `${entry.name} (${label})` : entry.name,
        slugName: label ? `${baseName(entry.name)} ${label}` : baseName(entry.name),
        type,
        waIds: part.waIds,
        personId: person._id,
        kind: entry.kind,
        language,
        guidance: entry.rules,
        source: 'chat-map-routes.json',
      });
      return { chat, label };
    });
    entries.push({ name: entry.name, kind: 'dm', chats: mine, person, entry });
  }

  // Allowlisted ids the chat map does not know: a chat each. The owner's ids are never seeded as anyone else's chat.
  const carlosAll = new Set([...list(routesFile.carlos.ids), ...Object.keys(alert)]);
  const known = new Set([...chats.flatMap((c) => c.waIds), ...carlosAll]);
  const isQuiet = (id) => excludedIds.has(id) || suppressedIds.has(id);
  for (const waId of unique([...Object.keys(allowed), ...Object.keys(passAll)])) {
    if (known.has(waId) || isQuiet(waId)) continue;
    const desc = String(allowed[waId] ?? passAll[waId] ?? '');
    const name = desc.split(' (')[0].trim().slice(0, 80) || 'Unnamed chat';
    const type = isGroupId(waId) ? 'group' : 'dm';
    const chat = addChat({ name, slugName: name, type, waIds: [waId], source: 'config-ottis.json (not on the chat map)' });
    entries.push({ name, kind: type, chats: [{ chat, label: null }], person: null });
    warn('chat-not-in-map', chat._id, `${name}: allowlisted in config-ottis.json but not on the chat map; seeded from its description.`);
    known.add(waId);
  }

  // ---- monitoring: modes, triage, caps --------------------------------------------------------
  const usedCaps = new Set();
  for (const chat of chats) {
    const m = chat.monitoring;
    if (m.mode === 'carlos') continue;
    const allowedIds = chat.waIds.filter((w) => has(allowed, w));
    const passIds = chat.waIds.filter((w) => has(passAll, w));
    if (allowedIds.length) m.mode = passIds.length ? 'pass-all' : 'address-gated';
    if (allowedIds.length && allowedIds.length !== chat.waIds.length) warn('mode-mismatch', chat._id, 'Some ids of this chat are allowlisted and some are not; seeding them as one monitored chat would widen today\'s gate.');
    if (passIds.length && allowedIds.length && passIds.length !== allowedIds.length) warn('mode-mismatch', chat._id, 'Some allowlisted ids of this chat are pass-all and some are not; seeding it as pass-all would widen today\'s gate.');
    if (passIds.length && !allowedIds.length) warn('pass-all-not-allowed', chat._id, 'In passAllChats but not in allowedChats: not monitored today, so seeded as off.');
    m.watchOnly = chat.waIds.some((w) => has(watchOnly, w));
    if (m.mode === 'pass-all' && triageCfg.enabled === true) {
      m.triage = triageCfg.mode === 'enforce' || chat.waIds.some((w) => enforce.has(w)) ? 'enforce' : 'shadow';
    } else if (chat.waIds.some((w) => enforce.has(w))) {
      warn('triage-enforce-ignored', chat._id, 'In localTriage.enforceChats, but triage only runs on pass-all chats; seeded as off.');
    }
    const note = chat.waIds.map((w) => triageNotes[w]).find((n) => typeof n === 'string' && n.trim());
    if (note) m.triageNote = cap(note, 2000);
    if (MONITORED.has(m.mode)) {
      const keys = chat.waIds.filter((w) => has(limits, w));
      for (const w of keys) usedCaps.add(w);
      if (keys.length) {
        const c = limits[keys[0]];
        if (['chatMax', 'senderMax', 'windowSec'].every((k) => Number.isInteger(c?.[k]) && c[k] >= 1)) {
          m.rateCap = { chatMax: c.chatMax, senderMax: c.senderMax, windowSec: c.windowSec, exemptFromGlobal: c.exemptFromGlobal === true };
        } else warn('rate-cap-incomplete', chat._id, 'Its chatLimits entry lacks chatMax, senderMax or windowSec; no cap is written (global limits apply).');
        if (keys.length > 1) warn('rate-cap-conflict', chat._id, 'More than one id of this chat has a cap; the first is used.');
      }
    }
  }
  let quietConfigIds = 0;
  const configId = (code, id, text) => (isQuiet(id) ? quietConfigIds++ : warn(code, null, text));
  for (const key of Object.keys(limits)) if (!usedCaps.has(key)) configId('orphan-rate-cap', key, `chatLimits key ${key} is not an allowlisted chat; dropped.`);
  for (const id of enforce) if (!known.has(id)) configId('config-id-unknown', id, `localTriage.enforceChats id ${id} is on no chat.`);
  for (const id of Object.keys(triageNotes)) if (!known.has(id)) configId('config-id-unknown', id, `localTriage.notes id ${id} is on no chat.`);
  for (const id of Object.keys(watchOnly)) if (!known.has(id)) configId('config-id-unknown', id, `watchOnlyChats id ${id} is on no chat.`);
  if (quietConfigIds) warn('config-id-not-seeded', null, `${quietConfigIds} config entries belong to entries that are not seeded; dropped.`);

  // ---- references from the manual file into the planned docs -----------------------------------
  const nameCount = new Map();
  for (const e of entries) nameCount.set(e.name, (nameCount.get(e.name) ?? 0) + 1);
  /** The entry a manual reference {chat, waId?} names; a shared name needs a waId to pick one. */
  function entryOf(ref, where) {
    const name = ref?.chat;
    if (suppressedNames.has(name)) {
      suppressedRefs++;
      return null;
    }
    const hits = entries.filter((e) => e.name === name);
    if (!hits.length) {
      warn('manual-ref-unresolved', null, `${where}: no chat named "${name}" on the chat map.`);
      return null;
    }
    if (hits.length > 1) {
      const pick = typeof ref.waId === 'string' ? hits.find((e) => e.chats.some(({ chat }) => chat.waIds.includes(ref.waId))) : null;
      if (pick) return pick;
      warn('name-ambiguous', null, `${where}: ${hits.length} entries are named "${name}"; add a waId to the reference to pick one.`);
      return null;
    }
    return hits[0];
  }
  /** Chats of a manual reference {chat, number?, waId?}: all of the entry's chats, or the one with that label. */
  function chatsOf(ref, where) {
    const e = entryOf(ref, where);
    if (!e) return [];
    if (ref.number === undefined || ref.number === null) return e.chats.map((c) => c.chat);
    const hit = e.chats.filter((c) => c.label === ref.number).map((c) => c.chat);
    if (!hit.length) warn('manual-ref-unresolved', null, `${where}: ${ref.chat} has no number labelled "${ref.number}".`);
    return hit;
  }
  function personByName(name, where) {
    if (suppressedNames.has(name)) {
      suppressedRefs++;
      return null;
    }
    const isCarlos = name === carlosName;
    const hits = entries.filter((e) => e.name === name && e.person);
    if (isCarlos && hits.length === 1) return carlos;
    if (hits.length > 1) {
      warn('name-ambiguous', null, `${where}: more than one person is named "${name}".`);
      return null;
    }
    const p = hits[0]?.person ?? null;
    if (!p) warn('manual-ref-unresolved', null, `${where}: no person named "${name}".`);
    return p;
  }

  // ---- chat overrides from the manual file ---------------------------------------------------
  for (const [i, o] of list(manual.chats).entries()) {
    if (!isObject(o)) continue;
    const where = `manual chats[${i}]`;
    const restrictive = o.noLeak === true || o.noLeak === 'unclear' || o.replyPolicy === 'ask-first' || o.watchOnly === true;
    const targets = chatsOf(o, where);
    if (!targets.length) {
      if (restrictive && !suppressedNames.has(o.chat)) warn('noleak-unresolved', null, `${where} ("${o.chat}"): a no-leak, ask-first or watch-only setting matches no chat, so it would be lost.`);
      continue;
    }
    for (const chat of targets) {
      if (o.noLeak === 'unclear') {
        chat.noLeak = true;
        warn('noleak-assumed-on', chat._id, 'The notes leave noLeak unclear for this chat; it is seeded on. Set noLeak true or false in the manual file to decide.');
      } else if (typeof o.noLeak === 'boolean') chat.noLeak = o.noLeak;
      if (o.replyPolicy === 'answer-addressed' || o.replyPolicy === 'ask-first') chat.replyPolicy = o.replyPolicy;
      if (o.signature === 'ottis' || o.signature === 'carlos-via-ottis') chat.signature = o.signature;
      if (typeof o.watchOnly === 'boolean') chat.monitoring.watchOnly = chat.monitoring.watchOnly || o.watchOnly;
      if (typeof o.language === 'string') chat.language = normLanguage(o.language);
      from(chat._id, `manual: ${o.source ?? 'no source'}`);
    }
  }

  // ---- person overrides and do-not-contact ---------------------------------------------------
  for (const [i, o] of list(manual.persons).entries()) {
    if (!isObject(o)) continue;
    const where = `manual persons[${i}]`;
    const p = personByName(o.name, where);
    if (!p) {
      if (o.doNotContact === true && !suppressedNames.has(o.name)) warn('dnc-unresolved', null, `${where}: a do-not-contact person matches no one, so it would be lost.`);
      continue;
    }
    if (typeof o.language === 'string') p.language = normLanguage(o.language);
    if (o.doNotContact === true) p.doNotContact = true;
    if (isObject(o.verified)) {
      const at = time(o.verified.at);
      if (o.verified.unclear === true) warn('verification-dropped', p._id, 'The notes flag this verification as possibly stale; the person is seeded unverified.');
      else if (o.verified.method === 'otp' && at) p.verified = { method: 'otp', at };
      else warn('manual-value-invalid', p._id, 'verified needs method "otp" and a time.');
    }
    from(p._id, `manual: ${o.source ?? 'no source'}`);
  }
  let dncN = 0;
  for (const [i, o] of list(manual.doNotContact).entries()) {
    const where = `manual doNotContact[${i}]`;
    const phone = parseNumber(o?.phone).phone;
    const extra = list(o?.waIds).filter((w) => typeof w === 'string' && w.includes('@') && !isGroupId(w));
    if (!phone && !extra.length) {
      warn('dnc-unresolved', null, `${where}: no readable phone or WhatsApp id, so it would be lost.`);
      continue;
    }
    const waIds = unique([...(phone ? [cusOf(phone)] : []), ...extra]);
    const hit = persons.find((p) => p.waIds.some((w) => waIds.includes(w)) || (phone && (p.phones ?? []).includes(phone)));
    if (hit) {
      hit.doNotContact = true;
      from(hit._id, `manual: ${o.source ?? 'no source'} (do not contact)`);
      continue;
    }
    // No one on the chat map: still seeded, restrictively, as a person of its own.
    dncN += 1;
    const p = addPerson({ slugName: `do-not-contact-${dncN}`, waIds, phones: phone ? [phone] : [], trust: 'external' });
    p.doNotContact = true;
    from(p._id, `manual: ${o.source ?? 'no source'} (do not contact)`);
    if (o.newPerson !== true) warn('dnc-unresolved', p._id, `${where} matches no person on the chat map. It is seeded as a person of its own; confirm with newPerson: true (and add its lid to waIds if known).`);
    else if (!waIds.some((w) => w.endsWith('@lid'))) warn('dnc-lid-unknown', p._id, 'Only the c.us form of this number is known; a send to its lid form would not find this person.');
  }

  // ---- sessions ------------------------------------------------------------------------------
  const sessionByName = new Map();
  function addSession(def, source, fromManual) {
    const name = String(def.name).trim();
    const id = `session:${sessionSlug(name)}`;
    const aliases = unique(list(def.aliases).filter((a) => typeof a === 'string' && a.trim() && a !== name));
    const kind = ['ottis', 'claude-code', 'agent'].includes(def.kind) ? def.kind : 'claude-code';
    const trustOk = fromManual && TRUSTS.has(def.trust);
    if (!trustOk) {
      warn('session-trust-unknown', id, fromManual ? `Session ${name}: trust is missing or unknown; seeded as external until the manual file gives internal-session or external.` : `Session ${name} appears only in a route; seeded as external until the manual file lists it with a trust.`);
    }
    let verified;
    if (isObject(def.verified)) {
      const at = time(def.verified.at);
      if (def.verified.unclear === true) warn('verification-dropped', id, 'The notes flag this verification as possibly stale; the session is seeded unverified.');
      else if (def.verified.method === 'hmac-code' && at) verified = { method: 'hmac-code', at };
      else warn('manual-value-invalid', id, 'verified needs method "hmac-code" and a time.');
    }
    const s = {
      _id: id,
      name: cap(name, 200),
      aliases: aliases.length ? aliases : undefined,
      kind,
      trust: trustOk ? def.trust : 'external',
      repo: typeof def.repo === 'string' && def.repo ? cap(def.repo, 300) : undefined,
      verified,
      createdAt: STAMP,
      updatedAt: STAMP,
    };
    for (const n of [s.name, ...aliases]) {
      if (sessionByName.has(n)) warn('name-ambiguous', id, `The session name or alias "${n}" is used twice.`);
      else sessionByName.set(n, s);
    }
    sessions.push(s);
    from(id, source);
    for (const a of aliases) warn('alias-no-expiry', id, `Alias "${a}": decision 14 wants an expiry date on aliases, and session.schema.json has no field for it yet.`);
    return s;
  }
  for (const def of list(manual.sessions)) {
    if (!isObject(def) || typeof def.name !== 'string' || !def.name.trim()) {
      warn('manual-value-invalid', null, 'A manual session has no name; skipped.');
      continue;
    }
    if (sessionByName.has(def.name.trim())) {
      warn('name-ambiguous', null, `Manual session "${def.name}" is listed twice; the first is kept.`);
      continue;
    }
    addSession(def, `manual: ${def.source ?? 'no source'}`, true);
  }
  const sessionNamed = (raw) => sessionByName.get(String(raw ?? '').trim()) ?? sessionByName.get(baseName(raw));
  const sessionFor = (raw) => sessionNamed(raw) ?? addSession({ name: baseName(raw) }, 'chat-map-routes.json routes', false);
  for (const e of entries) for (const r of list(e.entry?.routes)) if (typeof r?.session === 'string') sessionFor(r.session);
  let ottisSession = sessions.find((s) => s.kind === 'ottis');
  if (!ottisSession) {
    ottisSession = addSession({ name: 'ottis', kind: 'ottis' }, 'assumed', false);
    warn('ottis-session-assumed', ottisSession._id, "No session of kind ottis in the manual file; Ottis's own session is assumed to be named ottis.");
  }

  // ---- grants --------------------------------------------------------------------------------
  function addGrant({ kind, at, words, channel, scope, appliesTo, validUntil, note, slug, source, byPersonId = carlos._id }) {
    const id = `grant:${grantSlug(`${localYmd(at, tz)}-${slug}`)}`;
    const g = {
      _id: id,
      kind,
      by: { personId: byPersonId, channel: ['session', 'whatsapp', 'in-person'].includes(channel) ? channel : 'session', words: cap(words, 2000), at },
      scope: cap(scope, 1000),
      appliesTo,
      validFrom: at,
      validUntil,
      status: 'active',
      note: note ? cap(note, 2000) : undefined,
      createdAt: at,
    };
    grants.push(g);
    from(id, source);
    if (now && Date.parse(at) > Date.parse(now)) warn('grant-date-future', id, 'This grant is dated after the run time (check defaultYear); it is not active yet.');
    return g;
  }

  /**
   * How long a grant lasts: the manual file wins (validUntil "permanent" or null = no end), else the prose.
   * @returns {{validUntil: string|null, unreadable: boolean, explicit: boolean}}
   */
  function validity(p, override) {
    if (override && has(override, 'validUntil')) {
      const v = override.validUntil;
      if (v === null || v === 'permanent') return { validUntil: null, unreadable: false, explicit: true };
      const t = time(v);
      return t ? { validUntil: t, unreadable: false, explicit: true } : { validUntil: null, unreadable: true, explicit: false };
    }
    if (p.unreadable) return { validUntil: null, unreadable: true, explicit: false };
    if (p.until) return { validUntil: p.until, unreadable: false, explicit: true };
    return { validUntil: null, unreadable: false, explicit: p.permanent };
  }

  /** Words, date, channel and validity: the manual entry wins field by field over the prose. */
  function grantParts(prose, override, where) {
    const p = grantFromProse(prose, YEAR, tz);
    let words = typeof override?.words === 'string' && override.words.trim() ? override.words.trim() : p.words.join(' / ');
    let at = p.at;
    if (override && has(override, 'at')) {
      at = time(override.at) ?? p.at;
      if (!time(override.at)) warn('manual-value-invalid', null, `${where}: the grant time in the manual file could not be read.`);
    }
    const placeholder = !words;
    if (placeholder) words = PLACEHOLDER_WORDS;
    const dated = !!at;
    return { words, at: at ?? UNDATED, dated, placeholder, channel: override?.channel ?? p.channel ?? 'session', ...validity(p, override) };
  }

  /** The warnings every grant gets from its parts; false when it must not be seeded. */
  function checkParts(parts, label) {
    if (parts.unreadable) {
      warn('valid-until-unreadable', null, `${label}: how long it lasts cannot be read (an "until" without a date, or "temporary"); it is not seeded. Set grant.validUntil in the manual file (a time, or "permanent").`);
      return false;
    }
    return true;
  }
  function noteParts(g, parts, label) {
    if (parts.placeholder) warn('grant-words-missing', g._id, `${label}: no quoted words in the sources.`);
    if (!parts.dated) warn('grant-date-missing', g._id, `${label}: no date in the sources; undatedAt is used.`);
    if (g.validUntil === null && !parts.explicit) warn('grant-permanent-assumed', g._id, `${label}: the sources give no end, so it is permanent until revoked. Set grant.validUntil in the manual file to confirm ("permanent") or to end it.`);
  }

  // Monitor grants: one per allowlisted chat, words and date from its descriptions.
  const monitorOverrides = list(manual.monitorGrants).filter(isObject);
  const usedOverrides = new Set();
  for (const e of entries) {
    for (const { chat, label } of e.chats) {
      if (!MONITORED.has(chat.monitoring.mode)) continue;
      const texts = unique(chat.waIds.flatMap((w) => [allowed[w], passAll[w]]).filter((t) => typeof t === 'string'));
      const parsed = texts.map((t) => grantFromProse(t, YEAR, tz));
      const best = parsed.find((x) => x.at && x.words.length) ?? parsed.find((x) => x.words.length) ?? parsed.find((x) => x.at) ?? null;
      const prose = best ? texts[parsed.indexOf(best)] : '';
      const shared = (nameCount.get(e.name) ?? 0) > 1;
      const fits = (o) => o.chat === e.name && (!shared || chat.waIds.includes(o.waId));
      const ov = monitorOverrides.find((o) => fits(o) && (o.number ?? null) === label) ?? monitorOverrides.find((o) => fits(o) && (o.number === undefined || o.number === null));
      if (ov) usedOverrides.add(ov);
      // The owner turned monitoring off: no grant, the chat is seeded unmonitored (only narrows access).
      if (ov?.off === true) {
        chat.monitoring = { mode: 'off', watchOnly: chat.monitoring.watchOnly, triage: 'off' };
        warn('monitor-off-by-choice', chat._id, `Monitor grant for ${chat.name}: turned off in the manual file; the chat is seeded unmonitored.`);
        from(chat._id, `manual: ${ov.source ?? 'no source'} (monitoring off)`);
        continue;
      }
      const parts = grantParts(prose, ov?.grant, `monitor grant for ${chat.name}`);
      // Any "until"/"temporary" in any of its descriptions counts.
      const anyUnreadable = parsed.some((x) => x.unreadable) && !(ov?.grant && has(ov.grant, 'validUntil'));
      if (!checkParts({ ...parts, unreadable: parts.unreadable || anyUnreadable }, `Monitor grant for ${chat.name}`)) {
        chat.monitoring = { mode: 'off', watchOnly: chat.monitoring.watchOnly, triage: 'off' };
        continue;
      }
      const passAllMode = chat.monitoring.mode === 'pass-all';
      const g = addGrant({
        kind: 'monitor',
        at: parts.at,
        words: parts.words,
        channel: parts.channel,
        scope: passAllMode ? `Every text in ${chat.name} wakes Ottis.` : `Messages addressed to Ottis in ${chat.name} wake it.`,
        appliesTo: { chatIds: [chat._id] },
        validUntil: parts.validUntil,
        note: `From config-ottis.json: ${texts.join(' | ')}`,
        slug: `${chat._id.slice(5)}-monitor`,
        source: ov ? `config-ottis.json; manual: ${ov.source ?? 'no source'}` : 'config-ottis.json',
      });
      chat.monitoring.grantId = g._id;
      noteParts(g, parts, `Monitor grant for ${chat.name}`);
    }
  }
  // Trust follows the monitoring that survived.
  for (const e of entries) {
    if (e.kind === 'dm' && e.person) e.person.trust = e.chats.some(({ chat }) => MONITORED.has(chat.monitoring.mode)) ? 'allowlisted-person' : 'external';
  }
  // An off that did not land would leave the chat monitored: blocking unless every chat it names is unmonitored.
  for (const o of monitorOverrides) {
    if (o.off !== true || usedOverrides.has(o) || suppressedNames.has(o.chat)) continue;
    const shared = (nameCount.get(o.chat) ?? 0) > 1;
    const named = entries.filter((e) => e.name === o.chat && (!shared || e.chats.some(({ chat }) => chat.waIds.includes(o.waId))));
    const targets = named.flatMap((e) => e.chats).filter(({ label }) => o.number === undefined || o.number === null || label === o.number);
    if (targets.length && targets.every(({ chat }) => !MONITORED.has(chat.monitoring.mode))) continue;
    warn('monitor-off-unresolved', null, `manual monitorGrants: the off for "${o.chat}" does not land on one monitored chat (check the name, number, waId, or a second override for the same chat). The chat stays as the sources say until it does.`);
  }
  // An override for a monitored chat that does not exist is dropped.
  for (const o of monitorOverrides) if (!entries.some((e) => e.name === o.chat) && !suppressedNames.has(o.chat)) warn('manual-ref-unresolved', null, `manual monitorGrants: no chat named "${o.chat}".`);

  // ---- route filters (before the routes) -------------------------------------------------------
  const filterFor = new Map(); // entry index|session id -> {ok, chatIds: Set, conditions, f}
  // An unresolved filter: every route it could guard stays out.
  const blockedRoutes = []; // {entry} | {sessionId}
  for (const [i, f] of list(manual.filters).entries()) {
    if (!isObject(f) || suppressedNames.has(f.chat)) continue;
    const where = `manual filters[${i}]`;
    const problems = [];
    const e = entryOf(f, where);
    const session = sessionNamed(f.session);
    if (!e) problems.push('the chat');
    if (!session) problems.push('the session');
    const conditions = [];
    if (f.requireMention === true) conditions.push({ path: 'message.mentionsOttis', op: 'eq', value: true });
    for (const value of list(f.textMatches)) if (typeof value === 'string' && value) conditions.push({ path: 'message.text', op: 'matches', value, flags: 'i' });
    if (list(f.fromPersons).length) {
      const ids = [];
      for (const name of f.fromPersons) {
        const p = personByName(name, where);
        if (p) ids.push(p._id);
        else problems.push('a sender in fromPersons');
      }
      if (ids.length) conditions.push({ path: 'actor.id', op: 'in', value: unique(ids) });
    }
    if (typeof f.pending === 'string' && f.pending.trim()) problems.push('a condition still written as prose (pending)');
    if (!conditions.length) problems.push('every condition (none given)');
    let targets = e ? e.chats.map((c) => c.chat) : [];
    if (e && f.number !== undefined && f.number !== null) {
      targets = e.chats.filter((c) => c.label === f.number).map((c) => c.chat);
      if (!targets.length) problems.push('the number');
    }
    const key = e && session ? `${entries.indexOf(e)}|${session._id}` : null;
    if (key && filterFor.has(key)) {
      // A second filter on the same route: keeping either alone would drop the other's conditions.
      filterFor.get(key).ok = false;
      warn('filter-duplicate', null, `${where} (${f.chat} -> ${f.session}): another filter already guards this route. Combine them into one; the route is not seeded until then.`);
    } else if (key) filterFor.set(key, { ok: !problems.length, chatIds: new Set(targets.map((c) => c._id)), conditions, f });
    else if (e) blockedRoutes.push({ entry: e });
    else if (session) blockedRoutes.push({ sessionId: session._id });
    if (problems.length) warn('filter-unresolved', null, `${where} (${f.chat} -> ${f.session}): ${unique(problems).join(', ')} could not be resolved. The route it guards is not seeded until it is.`);
  }

  // ---- routes --------------------------------------------------------------------------------
  const manualRoutes = list(manual.routes).filter(isObject);
  const usedManualRoutes = new Set();
  const routeKey = new Map(); // chatId|sessionId -> route
  for (const [ei, e] of entries.entries()) {
    const shared = (nameCount.get(e.name) ?? 0) > 1;
    for (const r of list(e.entry?.routes)) {
      if (!isObject(r) || typeof r.session !== 'string') {
        warn('route-unreadable', null, `${e.name}: a route has no session; skipped.`);
        continue;
      }
      const session = sessionFor(r.session);
      const sSlug = session._id.slice(8);
      const label = `${e.name} -> ${session.name}`;
      const mi = manualRoutes.findIndex(
        (m) => m.chat === e.name && (m.session === r.session || baseName(m.session) === baseName(r.session) || sessionNamed(m.session) === session) && (!shared || e.chats.some(({ chat }) => chat.waIds.includes(m.waId))),
      );
      if (shared && mi < 0 && manualRoutes.some((m) => m.chat === e.name)) warn('name-ambiguous', null, `manual routes: "${e.name}" is shared by more than one entry; add a waId to pick one.`);
      const m = mi >= 0 ? manualRoutes[mi] : null;
      if (mi >= 0) usedManualRoutes.add(mi);
      if (!DIRECTIONS.has(r.direction)) {
        warn('route-direction-invalid', null, `${label}: direction ${r.direction}; skipped.`);
        continue;
      }
      if (blockedRoutes.some((b) => b.entry === e || b.sessionId === session._id)) continue;
      let targets = e.chats.map((c) => c.chat);
      if (e.chats.length > 1) {
        if (list(m?.numbers).length) {
          targets = e.chats.filter((c) => m.numbers.includes(c.label)).map((c) => c.chat);
          if (targets.length !== unique(m.numbers).length) warn('manual-ref-unresolved', null, `manual routes: ${label} names a number label that does not exist; only the ones that do are routed.`);
        } else {
          // Routes are per chat: never widen to all of a person's numbers.
          warn('route-number-unmapped', null, `${label}: the person has ${e.chats.length} numbers and the manual file does not say which this route uses (routes[].numbers). Not seeded until it does.`);
          continue;
        }
      }
      const filter = filterFor.get(`${ei}|${session._id}`);
      if (filter && !filter.ok) continue; // filter-unresolved already said so
      if (filter && r.direction !== 'out') {
        const uncovered = targets.filter((c) => !filter.chatIds.has(c._id));
        if (uncovered.length) {
          warn('filter-unresolved', null, `${label}: the route filter does not cover ${uncovered.length} of its chats; those are not seeded.`);
          targets = targets.filter((c) => filter.chatIds.has(c._id));
        }
      }
      if (!targets.length) continue;
      const entrySlug = e.chats.length > 1 ? e.person._id.slice(7) : targets[0]._id.slice(5);
      const parts = grantParts(r.grant ?? '', m?.grant, `route ${label}`);
      if (!checkParts(parts, `Route grant ${label}`)) continue;
      const verb = { in: 'receives messages from', out: 'may have Ottis send to', both: 'receives messages from, and may have Ottis send to,' }[r.direction];
      const g = addGrant({
        kind: 'route',
        at: parts.at,
        words: parts.words,
        channel: parts.channel,
        scope: `${session.name} ${verb} ${targets.map((c) => c.name).join(' and ')}.`,
        appliesTo: { sessionIds: [session._id], chatIds: targets.map((c) => c._id) },
        validUntil: parts.validUntil,
        note: [`From chat-map-routes.json: ${r.grant ?? '(no grant text)'}`, m?.grant?.note].filter(Boolean).join(' '),
        slug: `${entrySlug}-${sSlug}-route`,
        source: m ? `chat-map-routes.json; manual: ${m.source ?? 'no source'}` : 'chat-map-routes.json',
      });
      noteParts(g, parts, `Route grant ${label}`);
      const textOf = (v, side) => {
        if (typeof v === 'string' && v.trim()) return cap(v.trim(), 1000);
        warn('route-text-missing', null, `${label}: no "${side}" text; a placeholder is used.`);
        return PLACEHOLDER_TEXT;
      };
      for (const chat of targets) {
        const id = `route:${chat._id.slice(5)}--${sSlug}`;
        if (routeKey.has(`${chat._id}|${session._id}`)) {
          warn('route-duplicate', id, 'The chat map lists this chat and session twice; the first is kept.');
          continue;
        }
        const route = {
          _id: id,
          chatId: chat._id,
          sessionId: session._id,
          direction: r.direction,
          in: r.direction === 'out' ? null : textOf(r.in, 'in'),
          out: r.direction === 'in' ? null : textOf(r.out, 'out'),
          grantId: g._id,
          notifyCarlos: typeof m?.notifyCarlos === 'boolean' ? m.notifyCarlos : true,
          signature: typeof m?.signature === 'string' && m.signature.trim() ? cap(m.signature.trim(), 200) : undefined,
          status: 'active',
          createdAt: parts.at,
          updatedAt: parts.at,
        };
        routes.push(route);
        routeKey.set(`${chat._id}|${session._id}`, route);
        from(id, m ? `chat-map-routes.json; manual: ${m.source ?? 'no source'}` : 'chat-map-routes.json');
        if (r.direction !== 'out' && chat.monitoring.mode === 'off') warn('route-in-unmonitored', id, 'An inbound route on a chat that is not monitored: nothing from it reaches Ottis to relay.');
        if (filter && r.direction !== 'out') {
          const ruleId = `rule:relay.${chat._id.slice(5)}.${sSlug}.filter`;
          rules.push({
            _id: ruleId,
            action: 'relay',
            priority: 600,
            effect: 'deny',
            when: { all: [{ path: 'context.route.id', op: 'eq', value: id }, { not: { all: filter.conditions } }] },
            reason: 'request-incomplete',
            description: typeof filter.f.description === 'string' && filter.f.description ? cap(filter.f.description, 1000) : undefined,
            obligations: [],
            enabled: true,
            locked: false,
            source: { from: cap(`manual: ${filter.f.source ?? 'no source'}`, 200), grantId: g._id },
            createdAt: STAMP,
            updatedAt: STAMP,
          });
          from(ruleId, `manual: ${filter.f.source ?? 'no source'}`);
        }
      }
    }
  }
  manualRoutes.forEach((m, i) => {
    if (!usedManualRoutes.has(i) && !suppressedNames.has(m.chat)) warn('manual-ref-unresolved', null, `manual routes: ${m.chat} -> ${m.session} matches no route on the chat map.`);
  });
  for (const [key, f] of filterFor) {
    const [ei, sid] = key.split('|');
    if (f.ok && !entries[+ei].chats.some(({ chat }) => routeKey.has(`${chat._id}|${sid}`)) && !list(entries[+ei].entry?.routes).some((r) => sessionNamed(r?.session)?._id === sid)) {
      warn('manual-ref-unresolved', null, `manual filters: ${f.f.chat} -> ${f.f.session} has no route on the chat map.`);
    }
  }

  // Other recorded permissions from the notes, given by the owner unless `by` names another person.
  const GRANT_KINDS = new Set(['monitor', 'route', 'rule', 'approval', 'consent', 'impersonation-test', 'verification']);
  for (const [i, o] of list(manual.grants).entries()) {
    if (!isObject(o)) continue;
    const where = `manual grants[${i}]`;
    const giver = o.by === undefined ? carlos : personByName(o.by, where);
    const at = time(o.at);
    const words = typeof o.words === 'string' ? o.words.trim() : '';
    if (!GRANT_KINDS.has(o.kind) || !giver || !at || !words || typeof o.scope !== 'string' || !o.scope.trim()) {
      warn('manual-value-invalid', null, `${where}: needs a kind, a known giver, a time, words and a scope; skipped.`);
      continue;
    }
    const a = isObject(o.appliesTo) ? o.appliesTo : {};
    const chatIds = unique(list(a.chats).flatMap((ref) => chatsOf(ref, where).map((c) => c._id)));
    const personIds = unique(list(a.persons).map((n) => personByName(n, where)?._id).filter(Boolean));
    const sessionIds = unique(list(a.sessions).map((n) => sessionNamed(n)?._id).filter(Boolean));
    const wanted = list(a.chats).length + list(a.persons).length + list(a.sessions).length;
    const appliesTo = { sessionIds: sessionIds.length ? sessionIds : undefined, chatIds: chatIds.length ? chatIds : undefined, personIds: personIds.length ? personIds : undefined };
    if (!chatIds.length && !personIds.length && !sessionIds.length) {
      warn('manual-ref-unresolved', null, `${where}: appliesTo names nothing that exists; skipped.`);
      continue;
    }
    if (chatIds.length + personIds.length + sessionIds.length < wanted) warn('manual-ref-unresolved', null, `${where}: part of appliesTo does not resolve; the grant covers the rest only.`);
    const v = validity({ until: null, unreadable: false, permanent: false }, has(o, 'validUntil') ? o : null);
    if (!checkParts(v, where)) continue;
    const target = (chatIds[0] ?? personIds[0] ?? sessionIds[0]).replace(/^[a-z]+:/, '');
    const g = addGrant({
      kind: o.kind,
      at,
      words,
      channel: o.channel,
      scope: o.scope.trim(),
      appliesTo,
      validUntil: v.validUntil,
      note: typeof o.note === 'string' ? o.note : undefined,
      slug: `${target}-${o.kind}`,
      source: `manual: ${o.source ?? 'no source'}`,
      byPersonId: giver._id,
    });
    noteParts(g, { ...v, dated: true, placeholder: false }, where);
  }

  // ---- settings ------------------------------------------------------------------------------
  const ottisCfg = isObject(routesFile.ottis) ? routesFile.ottis : {};
  const ottisPhone = parseNumber(ottisCfg.number).phone;
  const settings = {
    _id: 'settings:main',
    timezone: tz,
    ottis: {
      sessionId: ottisSession._id,
      waIds: unique([ottisCfg.lid, ottisPhone ? cusOf(ottisPhone) : null].filter((x) => typeof x === 'string' && x)),
      phone: ottisPhone ?? '',
    },
    limits: config.limits,
    batching: config.batching,
    followUpWindowSec: config.followUpWindowSec,
    retentionDays: config.retentionDays,
    morningBrief: typeof config.morningBrief === 'string' ? config.morningBrief : undefined,
    triage: { enabled: triageCfg.enabled === true, mode: triageCfg.mode === 'enforce' ? 'enforce' : 'shadow' },
    guidance: [...list(routesFile.globalRules), ...list(routesFile.carlos.rules)].filter((g) => typeof g === 'string' && g.trim()).map((g) => cap(g, 1000)),
    updatedAt: STAMP,
  };
  from('settings:main', 'config-ottis.json; chat-map-routes.json ottis, globalRules, carlos.rules');
  if (manual.settings?.source) from('settings:main', `manual: ${manual.settings.source} (timezone)`);

  // ---- rules: unlocked defaults with today's overrides ---------------------------------------
  for (const def of defaults) {
    if (def.locked === true) continue;
    const r = { ...structuredClone(def), createdAt: STAMP, updatedAt: STAMP };
    let src = 'rules/defaults';
    if (r._id === 'rule:wake.named') {
      const patterns = list(config.addressPatterns).filter((p) => typeof p === 'string' && p);
      if (patterns.length) {
        r.when = { any: patterns.map((value) => ({ path: 'message.text', op: 'matches', value, flags: 'i' })) };
        r.source = { from: 'config-ottis.json addressPatterns' };
        src = 'rules/defaults; config-ottis.json addressPatterns';
      } else warn('address-patterns-missing', r._id, 'No addressPatterns in config-ottis.json; the default pattern stays.');
    }
    if (r._id === 'rule:wake.stale') {
      if (Number.isInteger(config.maxAgeSec) && config.maxAgeSec >= 0) {
        r.when = { ...r.when, value: config.maxAgeSec };
        r.source = { from: 'config-ottis.json maxAgeSec' };
        src = 'rules/defaults; config-ottis.json maxAgeSec';
      } else warn('max-age-missing', r._id, 'No integer maxAgeSec in config-ottis.json; the default stays.');
    }
    if (r._id === 'rule:send.ottis-answers') {
      const swap = (c) => {
        if (Array.isArray(c?.all)) c.all.forEach(swap);
        else if (Array.isArray(c?.any)) c.any.forEach(swap);
        else if (c?.not) swap(c.not);
        else if (c?.path === 'actor.id' && c.op === 'eq') c.value = ottisSession._id;
      };
      swap(r.when);
    }
    rules.push(r);
    from(r._id, src);
  }

  // ---- open relays ---------------------------------------------------------------------------
  const relayCount = new Map();
  for (const [i, o] of list(manual.relays).entries()) {
    if (!isObject(o)) continue;
    const where = `manual relays[${i}]`;
    if (o.unclear === true) {
      warn('relay-not-seeded', null, `${where}: the notes leave it unclear whether this item is still open; not seeded. Remove "unclear" to seed it.`);
      continue;
    }
    let ambiguous = false;
    const endpoint = (ref) => {
      if (!isObject(ref)) return null;
      if (typeof ref.session === 'string') {
        const s = sessionNamed(ref.session);
        if (!s) warn('manual-ref-unresolved', null, `${where}: no session "${ref.session}".`);
        return s ? { sessionId: s._id } : null;
      }
      if (typeof ref.person === 'string') {
        const p = personByName(ref.person, where);
        return p ? { personId: p._id } : null;
      }
      if (typeof ref.chat === 'string') {
        const hits = chatsOf(ref, where);
        if (hits.length > 1) ambiguous = true;
        return hits.length === 1 ? { chatId: hits[0]._id } : null;
      }
      return null;
    };
    const fromEnd = endpoint(o.from);
    const toEnd = endpoint(o.to);
    if (ambiguous) {
      warn('relay-chat-ambiguous', null, `${where}: the chat has more than one number and the item does not say which; not seeded.`);
      continue;
    }
    if (!fromEnd || !toEnd) {
      warn('manual-ref-unresolved', null, `${where}: an endpoint does not resolve; skipped.`);
      continue;
    }
    let at = time(o.at);
    if (!at) {
      at = UNDATED;
      warn('relay-date-missing', null, `${where}: no readable time; undatedAt is used.`);
    }
    const ymd = localYmd(at, tz);
    const n = (relayCount.get(ymd) ?? 0) + 1;
    relayCount.set(ymd, n);
    const id = `relay:${ymd}-${String(n).padStart(3, '0')}`;
    const chatId = fromEnd.chatId ?? toEnd.chatId;
    const sessionId = fromEnd.sessionId ?? toEnd.sessionId;
    const route = chatId && sessionId ? routeKey.get(`${chatId}|${sessionId}`) : null;
    relays.push({
      _id: id,
      kind: ['await-reply', 'held-send', 'held-relay'].includes(o.kind) ? o.kind : 'await-reply',
      status: ['open', 'held'].includes(o.status) ? o.status : 'open',
      from: fromEnd,
      to: toEnd,
      routeId: route?._id,
      grantId: route?.grantId,
      heldReason: typeof o.heldReason === 'string' ? o.heldReason : undefined,
      heldUntil: time(o.heldUntil) ?? undefined,
      summary: cap(String(o.summary ?? '').trim() || '(no summary)', 300),
      createdAt: at,
      updatedAt: at,
    });
    from(id, `manual: ${o.source ?? 'no source'}`);
  }

  if (suppressedRefs) warn('manual-ref-not-seeded', null, `${suppressedRefs} manual reference(s) point at entries that are not seeded; skipped.`);
  for (const w of list(manual.warnings)) {
    if (isObject(w) && typeof w.code === 'string') {
      warn(w.code, typeof w.id === 'string' ? w.id : null, `${w.about ?? ''}${w.source ? ` (${w.source})` : ''}`, w.severity === 'blocking' || BLOCKING.has(w.code) ? 'blocking' : 'info');
    }
  }

  const docs = prune({
    chats: chats.sort(byId),
    persons: persons.sort(byId),
    sessions: sessions.sort(byId),
    routes: routes.sort(byId),
    grants: grants.sort(byId),
    rules: rules.sort(byId),
    relays: relays.sort(byId),
    settings: [settings],
  });
  return { docs, warnings, provenance };
}
