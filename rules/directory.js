// buildDirectory(docs) -> directory: read-only lookups over the stored documents. Pure: the documents
// are copied and frozen.

const deepFreeze = (o) => {
  if (o !== null && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
};

/** ISO-8601 string (or Date) -> epoch ms. Throws on anything else: time is always an input. */
export function toMs(now) {
  const ms = now instanceof Date ? now.getTime() : typeof now === 'string' ? Date.parse(now) : Number.NaN;
  if (Number.isNaN(ms)) throw new TypeError(`expected an ISO-8601 time, got ${JSON.stringify(now)}`);
  return ms;
}

/** A grant is active when status is active and validFrom <= now < validUntil (null = permanent). */
export function isGrantActive(grant, now) {
  if (!grant || grant.status !== 'active') return false;
  const t = toMs(now);
  return Date.parse(grant.validFrom) <= t && (grant.validUntil === null || t < Date.parse(grant.validUntil));
}

function indexBy(list, key, what) {
  const map = new Map();
  for (const doc of list) {
    for (const k of [].concat(key(doc) ?? [])) {
      if (map.has(k) && map.get(k) !== doc) throw new Error(`buildDirectory: duplicate ${what} ${JSON.stringify(k)}`);
      map.set(k, doc);
    }
  }
  return map;
}

function pickSettings(settings) {
  if (Array.isArray(settings)) return settings.find((s) => s?._id === 'settings:main') ?? null;
  return settings ?? null;
}

/**
 * @param {{chats?, persons?, sessions?, routes?, grants?, settings?}} docs  arrays of stored documents
 * @returns a frozen directory. Duplicates the unique indexes would refuse throw, so a lookup has at most one answer.
 */
export function buildDirectory(docs = {}) {
  const d = structuredClone({
    chats: docs.chats ?? [],
    persons: docs.persons ?? [],
    sessions: docs.sessions ?? [],
    routes: docs.routes ?? [],
    grants: docs.grants ?? [],
    settings: pickSettings(docs.settings),
  });

  const ids = {
    chat: indexBy(d.chats, (x) => x._id, 'chat _id'),
    person: indexBy(d.persons, (x) => x._id, 'person _id'),
    session: indexBy(d.sessions, (x) => x._id, 'session _id'),
    route: indexBy(d.routes, (x) => x._id, 'route _id'),
    grant: indexBy(d.grants, (x) => x._id, 'grant _id'),
  };
  const chatByWa = indexBy(d.chats, (x) => x.waIds, 'chat waId');
  const personByWa = indexBy(d.persons, (x) => x.waIds, 'person waId');
  const sessionByName = indexBy(d.sessions, (x) => [x.name, ...(x.aliases ?? [])], 'session name or alias');
  const routeByPair = indexBy(d.routes, (x) => `${x.chatId}|${x.sessionId}`, 'route for chat|session');
  const carlosList = d.persons.filter((p) => p.trust === 'carlos-whatsapp');
  if (carlosList.length > 1) throw new Error('buildDirectory: more than one person with trust carlos-whatsapp');

  deepFreeze(d);
  const get = (map) => (k) => (typeof k === 'string' ? map.get(k) ?? null : null);

  const routeFor = (chatId, sessionId) => routeByPair.get(`${chatId}|${sessionId}`) ?? null;

  return Object.freeze({
    ...d,
    /** The one person with trust carlos-whatsapp, or null. */
    carlos: carlosList[0] ?? null,
    chat: get(ids.chat),
    person: get(ids.person),
    session: get(ids.session),
    route: get(ids.route),
    grant: get(ids.grant),
    chatByWaId: get(chatByWa),
    personByWaId: get(personByWa),
    /** By current name or any earlier alias, exact match. */
    sessionByName: get(sessionByName),
    /** The route doc for a chat and a session, whatever its status. */
    routeFor,
    /** The route for a chat and a session if it is active now: status active and its grant active. */
    activeRoute(chatId, sessionId, now) {
      const r = routeFor(chatId, sessionId);
      return r && r.status === 'active' && isGrantActive(ids.grant.get(r.grantId), now) ? r : null;
    },
    /**
     * Grants active at `now` that apply to the given ids: every list in appliesTo must hold one of the given ids.
     * @param {{chatIds?: string[], sessionIds?: string[], personIds?: string[]}} refs
     */
    activeGrants(now, refs = {}) {
      return d.grants.filter((g) => {
        const lists = Object.entries(g.appliesTo ?? {});
        return isGrantActive(g, now) && lists.length > 0 && lists.every(([k, list]) => (refs[k] ?? []).some((id) => list.includes(id)));
      });
    },
  });
}
