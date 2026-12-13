// Routing (docs/phase-1.md §6): pure functions over the directory, plus the request builders for `relay`
// (chat -> session) and `send` (to a chat through Ottis). Plan functions return documents for the caller to
// write after a change-config allow; they never write and never read the clock (opts.now).
import { isGrantActive } from './directory.js';
import { resolveActor } from './trust.js';
import { validateDoc } from './schemas.js';
import {
  actorPersonId,
  chatTarget,
  grantKinds,
  isoNow,
  localDate,
  localHour,
  lookupChat,
  optionalBoolean,
  requireBoolean,
  routeFacts,
  targetPerson,
} from './facts.js';

export const DIRECTIONS = Object.freeze(['in', 'out', 'both']);
const DEFAULT_IN = 'Messages for this session, verbatim with sender, origin number and local time.';
const DEFAULT_OUT = 'Messages and files the session asks for, after Ottis checks them.';
const ALLOWLISTED = new Set(['address-gated', 'pass-all']);
const NEEDS_WORDS = "grant words are required: only plan this when Carlos asked for it (his words, verbatim)";

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const slugOf = (id) => id.slice(id.indexOf(':') + 1);

function assertValid(entity, doc) {
  const errors = validateDoc(entity, doc);
  if (errors.length) throw new Error(`${entity} ${doc._id}: ${errors.join('; ')}`);
  return doc;
}

function slugify(name) {
  const slug = String(name)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '');
  if (!slug) throw new Error(`cannot make an id from the name ${JSON.stringify(name)}; pass opts.id`);
  return slug;
}

/** The first of base, base-2, base-3... that is not a grant id yet. */
function freeGrantId(directory, base) {
  if (!directory.grant(base)) return base;
  for (let n = 2; ; n++) if (!directory.grant(`${base}-${n}`)) return `${base}-${n}`;
}

const sessionOf = (directory, ref) => directory.session(ref) ?? directory.sessionByName(ref);

function giver(opts, directory) {
  const personId = opts.by ?? directory.carlos?._id;
  if (!personId || !directory.person(personId)) throw new Error('no grant giver: pass opts.by (a person id) or add Carlos to the directory');
  return personId;
}

/** A chat by any of its ids (_id or waId), or by a unique piece of its name, case-insensitive. */
export function findChat(directory, query) {
  const q = String(query ?? '').toLowerCase();
  const byId = directory.chats.find((c) => c._id.toLowerCase() === q || c.waIds.some((id) => id.toLowerCase() === q));
  if (byId) return byId;
  const hits = directory.chats.filter((c) => c.name.toLowerCase().includes(q));
  if (hits.length === 1) return hits[0];
  if (!hits.length) throw new Error(`no chat matches "${query}"`);
  throw new Error(`"${query}" matches ${hits.length} chats: ${hits.map((c) => c.name).join(' | ')}. Use the chat id.`);
}

/** {sessionId: [{routeId, chatId, chat, type, direction, in, out, grantId}]} for routes with status active. */
export function routesBySession(directory) {
  const out = {};
  const routes = directory.routes.filter((r) => r.status === 'active').sort((a, b) => cmp(a.sessionId, b.sessionId) || cmp(a.chatId, b.chatId));
  for (const r of routes) {
    const chat = directory.chat(r.chatId);
    (out[r.sessionId] ??= []).push({
      routeId: r._id,
      chatId: r.chatId,
      chat: chat?.name ?? null,
      type: chat?.type ?? null,
      direction: r.direction,
      in: r.in,
      out: r.out,
      grantId: r.grantId,
    });
  }
  return out;
}

/**
 * What needs fixing in the directory at `now`, sorted:
 *   dangling-id: a reference to a document that does not exist;
 *   route-dead-grant: an active route whose grant is missing or not active;
 *   monitored-without-grant: an address-gated or pass-all chat without an active monitor grant.
 * @returns {{kind: string, id: string, detail: string}[]} empty when clean
 */
export function checkDirectory(directory, now) {
  const problems = [];
  const add = (kind, id, detail) => problems.push({ kind, id, detail });
  const ref = (id, field, target, lookup) => {
    if (target !== undefined && !lookup(target)) add('dangling-id', id, `${field} ${target} not found`);
  };
  for (const c of directory.chats) {
    ref(c._id, 'personId', c.personId, directory.person);
    ref(c._id, 'monitoring.grantId', c.monitoring.grantId, directory.grant);
    if (ALLOWLISTED.has(c.monitoring.mode) && !isGrantActive(directory.grant(c.monitoring.grantId), now)) {
      add('monitored-without-grant', c._id, c.monitoring.grantId ? `grant ${c.monitoring.grantId} is not active` : 'no monitoring.grantId');
    }
  }
  for (const r of directory.routes) {
    ref(r._id, 'chatId', r.chatId, directory.chat);
    ref(r._id, 'sessionId', r.sessionId, directory.session);
    ref(r._id, 'grantId', r.grantId, directory.grant);
    if (r.status === 'active' && !isGrantActive(directory.grant(r.grantId), now)) add('route-dead-grant', r._id, `grant ${r.grantId} is not active`);
  }
  for (const g of directory.grants) {
    ref(g._id, 'by.personId', g.by.personId, directory.person);
    for (const id of g.appliesTo.chatIds ?? []) ref(g._id, 'appliesTo.chatIds', id, directory.chat);
    for (const id of g.appliesTo.sessionIds ?? []) ref(g._id, 'appliesTo.sessionIds', id, directory.session);
    for (const id of g.appliesTo.personIds ?? []) ref(g._id, 'appliesTo.personIds', id, directory.person);
    ref(g._id, 'supersedes', g.supersedes, directory.grant);
  }
  if (directory.settings) ref(directory.settings._id, 'ottis.sessionId', directory.settings.ottis?.sessionId, directory.session);
  return problems.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.id, b.id) || cmp(a.detail, b.detail));
}

/**
 * Plans adding a chat to monitoring: one chat document and the monitor grant that holds the owner's words.
 * @param {{now: string, waIds: string[], type: 'group'|'dm', name: string, words: string,
 *   id?: string, by?: string, channel?: 'session'|'whatsapp'|'in-person', passAll?: boolean,
 *   note?: string, kind?: string, language?: string, personId?: string, guidance?: string[],
 *   replyPolicy?: 'answer-addressed'|'ask-first', triage?: 'off'|'shadow'|'enforce', validUntil?: string|null}} opts
 * @returns {{chat: object, grant: object}}
 */
export function planAddChat(opts, directory) {
  const now = isoNow(opts.now);
  const { waIds, type, name, words } = opts;
  if (!Array.isArray(waIds) || !waIds.length) throw new Error('a chat id is required');
  if (!name) throw new Error('name is required');
  if (!words) throw new Error(NEEDS_WORDS);
  if (type !== 'group' && type !== 'dm') throw new Error('type must be group or dm');
  for (const x of waIds) {
    if (type === 'group' && !String(x).endsWith('@g.us')) throw new Error(`${x} is not a group id (...@g.us)`);
    if (type === 'dm' && String(x).endsWith('@g.us')) throw new Error(`${x} is a group id; use type group`);
    if (directory.chatByWaId(x)) throw new Error(`${x} is already on the chat map`);
  }
  const slug = opts.id ? slugOf(opts.id) : slugify(name);
  const chatId = `chat:${slug}`;
  if (directory.chat(chatId)) throw new Error(`${chatId} already exists; pass opts.id`);
  if (opts.personId !== undefined && !directory.person(opts.personId)) throw new Error(`${opts.personId} not found`);
  const by = giver(opts, directory);
  const passAll = opts.passAll === true;
  const triageSettings = directory.settings?.triage;
  const triage = opts.triage ?? (passAll && triageSettings?.enabled ? triageSettings.mode : 'off');
  const grantId = freeGrantId(directory, `grant:${localDate(now, directory)}-${slug}-monitor`);

  const chat = {
    _id: chatId,
    name,
    type,
    waIds: [...waIds],
    ...(opts.personId !== undefined ? { personId: opts.personId } : {}),
    ...(opts.kind ? { kind: opts.kind } : {}),
    language: opts.language ?? 'Spanish',
    monitoring: {
      mode: passAll ? 'pass-all' : 'address-gated',
      watchOnly: false,
      triage,
      ...(opts.note ? { triageNote: opts.note } : {}),
      grantId,
    },
    replyPolicy: opts.replyPolicy ?? 'answer-addressed',
    guidance: [...(opts.guidance ?? [])],
    createdAt: now,
    updatedAt: now,
  };
  const grant = {
    _id: grantId,
    kind: 'monitor',
    by: { personId: by, channel: opts.channel ?? 'session', words, at: now },
    scope: passAll ? `Every text in ${name} wakes Ottis.` : `Messages addressed to Ottis in ${name} wake it.`,
    appliesTo: { chatIds: [chatId] },
    validFrom: now,
    validUntil: opts.validUntil ?? null,
    status: 'active',
    createdAt: now,
  };
  return { chat: assertValid('chat', chat), grant: assertValid('grant', grant) };
}

/**
 * Plans opening or updating the route between a chat and a session, with a new route grant. An existing
 * route (even a closed one) is updated in place and reopened.
 * @param {{now: string, chat: string, session: string, direction: 'in'|'out'|'both', words: string,
 *   inText?: string, outText?: string, by?: string, channel?: string, validUntil?: string|null,
 *   notifyCarlos?: boolean, signature?: string}} opts  chat: id, waId or a unique piece of its
 *   name; session: id, name or alias
 * @returns {{route: object, grant: object, updated: boolean, warnings: string[]}}
 */
export function planSetRoute(opts, directory) {
  const now = isoNow(opts.now);
  const { direction, words } = opts;
  if (!DIRECTIONS.includes(direction)) throw new Error(`direction must be one of: ${DIRECTIONS.join(', ')}`);
  if (!opts.session) throw new Error('a session is required');
  if (!words) throw new Error(NEEDS_WORDS);
  const chat = findChat(directory, opts.chat);
  const session = sessionOf(directory, opts.session);
  if (!session) throw new Error(`no session "${opts.session}"`);
  const by = giver(opts, directory);
  const existing = directory.routeFor(chat._id, session._id);
  const routeId = existing ? existing._id : `route:${slugOf(chat._id)}--${slugOf(session._id)}`;
  if (!existing && directory.route(routeId)) throw new Error(`${routeId} already exists for another chat or session`);

  const grantId = freeGrantId(directory, `grant:${localDate(now, directory)}-${slugOf(chat._id)}-${slugOf(session._id)}-route`);
  const verb = { in: 'receives messages from', out: 'may have Ottis send to', both: 'receives messages from, and may have Ottis send to,' }[direction];
  const grant = {
    _id: grantId,
    kind: 'route',
    by: { personId: by, channel: opts.channel ?? 'session', words, at: now },
    scope: `${session.name} ${verb} ${chat.name}.`,
    appliesTo: { sessionIds: [session._id], chatIds: [chat._id] },
    validFrom: now,
    validUntil: opts.validUntil ?? null,
    status: 'active',
    ...(existing && directory.grant(existing.grantId) ? { supersedes: existing.grantId } : {}),
    createdAt: now,
  };
  const route = {
    _id: routeId,
    chatId: chat._id,
    sessionId: session._id,
    direction,
    in: direction === 'out' ? null : opts.inText || existing?.in || DEFAULT_IN,
    out: direction === 'in' ? null : opts.outText || existing?.out || DEFAULT_OUT,
    grantId,
    notifyCarlos: opts.notifyCarlos ?? existing?.notifyCarlos ?? true,
    ...((opts.signature ?? existing?.signature) ? { signature: opts.signature ?? existing.signature } : {}),
    status: 'active',
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  // a relay needs a monitored chat; a send to a chat off the allowlist rests on this route alone
  const warnings = [];
  const mode = chat.monitoring.mode;
  if (direction !== 'out' && mode === 'off') {
    warnings.push('the chat is not monitored, so nothing from it reaches Ottis to relay; add it with planAddChat first');
  }
  if (direction !== 'in' && !ALLOWLISTED.has(mode)) {
    warnings.push("the chat is not allowlisted; sends to it other than this route's need Carlos's OK");
  }
  return { route: assertValid('route', route), grant: assertValid('grant', grant), updated: !!existing, warnings };
}

/**
 * Plans closing a route: status closed, kept for history. Its grant is left as it is.
 * @param {{now: string, chat: string, session: string}} opts
 * @returns {{route: object}}
 */
export function planCloseRoute(opts, directory) {
  const now = isoNow(opts.now);
  const chat = findChat(directory, opts.chat);
  const session = sessionOf(directory, opts.session);
  const existing = session ? directory.routeFor(chat._id, session._id) : null;
  if (!existing || existing.status !== 'active') throw new Error(`${chat.name} has no active route to "${opts.session}"`);
  return { route: assertValid('route', { ...structuredClone(existing), status: 'closed', closedAt: now, updatedAt: now }) };
}

/** Plans adding a prose rule to a chat: it goes to chat.guidance, verbatim.
 * @param {{now: string, chat: string, text: string}} opts
 * @returns {{chat: object}}
 */
export function planAddGuidance(opts, directory) {
  const now = isoNow(opts.now);
  if (!opts.text) throw new Error('guidance text is required');
  const chat = structuredClone(findChat(directory, opts.chat));
  chat.guidance = [...(chat.guidance ?? []), opts.text];
  chat.updatedAt = now;
  return { chat: assertValid('chat', chat) };
}

function contentFacts(content, fn) {
  const c = content ?? {};
  return {
    kind: c.kind ?? 'text',
    hasSecrets: requireBoolean(c.hasSecrets, 'input.content.hasSecrets', fn),
    urgent: optionalBoolean(c.urgent, 'input.content.urgent', fn),
  };
}

/**
 * Builds the `relay` request: a message from a chat to a session.
 * @param {{identity: object, chat: string, session: string, online: boolean,
 *   content: {hasSecrets: boolean, kind?: string, urgent?: boolean}, message?: object}} input
 *   identity: the sender, as resolveActor takes it; session: id, name or alias; message: facts such as wakeRequest(...).message
 */
export function relayRequest(input, directory, now) {
  const nowIso = isoNow(now);
  const online = requireBoolean(input.online, 'input.online', 'relayRequest');
  const content = contentFacts(input.content, 'relayRequest');
  const actor = resolveActor(input.identity, directory);
  const chat = lookupChat(directory, input.chat);
  const session = sessionOf(directory, input.session);
  const id = session ? session._id : typeof input.session === 'string' && input.session.length >= 1 && input.session.length <= 200 ? input.session : null;
  const route = chat && session ? directory.activeRoute(chat._id, session._id, nowIso) : null;
  return {
    action: 'relay',
    actor,
    target: { kind: 'session', ...(id ? { id } : {}), session: { known: !!session, online, verified: !!session?.verified } },
    ...(input.message ? { message: structuredClone(input.message) } : {}),
    content,
    context: {
      now: nowIso,
      localHour: localHour(nowIso, directory),
      ...routeFacts(route),
      grantKinds: grantKinds(directory, nowIso, {
        chatIds: chat ? [chat._id] : [],
        sessionIds: session ? [session._id] : [],
        personIds: [actorPersonId(actor)],
      }),
    },
  };
}

/**
 * Builds the `send` request: something to post in a chat through Ottis.
 * @param {{identity: object, chat: string, ottisRunning: boolean,
 *   content: {hasSecrets: boolean, kind?: 'text'|'file'|'media', urgent?: boolean},
 *   carlosActiveInSession?: boolean, replyToAddressed?: boolean}} input
 *   identity: who asks, as resolveActor takes it; chat: the target chat (_id or waId)
 */
export function sendRequest(input, directory, now) {
  const nowIso = isoNow(now);
  const ottisRunning = requireBoolean(input.ottisRunning, 'input.ottisRunning', 'sendRequest');
  const content = contentFacts(input.content, 'sendRequest');
  const actor = resolveActor(input.identity, directory);
  const chat = lookupChat(directory, input.chat);
  const person = targetPerson(directory, chat, input.chat);
  const target = chatTarget(chat, input.chat, directory, nowIso);
  if (person) target.person = person;
  const sessionId = actor.kind === 'session' && actor.id ? actor.id : null;
  const route = chat && sessionId ? directory.activeRoute(chat._id, sessionId, nowIso) : null;
  return {
    action: 'send',
    actor,
    target,
    content,
    context: {
      now: nowIso,
      localHour: localHour(nowIso, directory),
      ...routeFacts(route),
      grantKinds: grantKinds(directory, nowIso, {
        chatIds: chat ? [chat._id] : [],
        sessionIds: sessionId ? [sessionId] : [],
        personIds: [actorPersonId(actor), person?.id],
      }),
      ottisRunning,
      carlosActiveInSession: optionalBoolean(input.carlosActiveInSession, 'input.carlosActiveInSession', 'sendRequest'),
      replyToAddressed: optionalBoolean(input.replyToAddressed, 'input.replyToAddressed', 'sendRequest'),
    },
  };
}
