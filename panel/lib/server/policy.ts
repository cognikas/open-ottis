// Read-only views over the policy data, through the core's loadPolicy: a document the engine would
// refuse shows "unavailable", never a partial picture (A10). Masked before leaving.
import type { Db } from 'mongodb';
import { loadPolicy } from 'ottis/db/load-policy';
import { defaultRules, isGrantActive } from 'ottis/rules';
import { audit } from './audit.ts';
import { raiseAlert } from './alerts.ts';
import { POLICY_COLLECTIONS } from './collections.ts';
import { isMaskedId, maskDeep, resolveMaskedId } from './mask.ts';
import { plainCondition } from './plain.ts';

export class PolicyUnavailable extends Error {
  constructor() {
    super('policy unavailable');
    this.name = 'PolicyUnavailable';
  }
}

type Doc = Record<string, unknown> & { _id: string };
export interface Directory {
  chats: Doc[];
  persons: Doc[];
  sessions: Doc[];
  routes: Doc[];
  grants: Doc[];
  settings: Doc | null;
  chat(id: string): Doc | null;
  person(id: string): Doc | null;
  session(id: string): Doc | null;
  grant(id: string): Doc | null;
}
export interface Snapshot {
  loadedAt: Date;
  ruleset: { version: string; rules: Doc[] };
  directory: Directory;
}

const KEY = Symbol.for('ottis.panel.policy');
const state = ((globalThis as Record<symbol, unknown>)[KEY] ??= { lastOk: null, lastAlert: 0 }) as { lastOk: { at: Date; version: string } | null; lastAlert: number };

/** Loads the policy now (no cache: the panel shows what the database holds). */
export async function loadSnapshot(db: Db): Promise<Snapshot> {
  try {
    const p = (await loadPolicy(db)) as { ruleset: Snapshot['ruleset']; directory: Directory };
    const loadedAt = new Date();
    state.lastOk = { at: loadedAt, version: p.ruleset.version };
    return { loadedAt, ...p };
  } catch (err) {
    if (err instanceof Error && /^Mongo/.test(err.name)) throw err;
    // The message can quote document ids: only the fact is recorded.
    await audit(db, { type: 'policy.load.failed', outcome: 'failed', meta: { error: err instanceof Error ? err.name : 'unknown' } });
    if (Date.now() - state.lastAlert > 5 * 60_000) {
      state.lastAlert = Date.now();
      await raiseAlert(db, 'policy.load-failed');
    }
    throw new PolicyUnavailable();
  }
}

export const LOCKED_TOTAL = defaultRules().filter((r) => r.locked === true).length;

const iso = (v: unknown): string | null => (typeof v === 'string' ? v : v instanceof Date ? v.toISOString() : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const clipText = (s: string, max = 600) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export interface Overview {
  mongo: 'ok';
  mongot: { ok: boolean; searchIndexes: number | null };
  counts: Record<string, number>;
  rulesetVersion: string;
  lockedRules: { present: number; total: number };
  enabledRules: number;
  lastLoad: string;
}

export async function overview(db: Db, snap: Snapshot): Promise<Overview> {
  const counts: Record<string, number> = {};
  for (const c of POLICY_COLLECTIONS) counts[c] = await db.collection(c).estimatedDocumentCount();
  let mongot: Overview['mongot'];
  try {
    const idx = await db.collection('chats').aggregate([{ $listSearchIndexes: {} }], { maxTimeMS: 3000 }).toArray();
    mongot = { ok: true, searchIndexes: idx.length };
  } catch {
    mongot = { ok: false, searchIndexes: null };
  }
  const rules = snap.ruleset.rules;
  return {
    mongo: 'ok',
    mongot,
    counts,
    rulesetVersion: snap.ruleset.version.slice(0, 12),
    lockedRules: { present: rules.filter((r) => r.locked === true && r.enabled === true).length, total: LOCKED_TOTAL },
    enabledRules: rules.filter((r) => r.enabled === true).length,
    lastLoad: snap.loadedAt.toISOString(),
  };
}

export type GrantStatus = 'active' | 'expired' | 'revoked' | 'superseded' | 'pending' | 'permanent';

export function grantStatus(g: Doc | null, now: string): GrantStatus | null {
  if (!g) return null;
  if (g.status === 'revoked' || g.status === 'superseded') return g.status;
  if (g.status === 'expired') return 'expired';
  if (isGrantActive(g, now)) return g.validUntil === null ? 'permanent' : 'active';
  const from = iso(g.validFrom);
  return from && from > now ? 'pending' : 'expired';
}

export interface ChatView {
  id: string;
  name: string;
  type: string;
  kind: string | null;
  waIds: string[];
  mode: string;
  watchOnly: boolean;
  triage: string;
  rateCap: { chatMax: number; senderMax: number; windowSec: number; exemptFromGlobal: boolean } | null;
  replyPolicy: string | null;
  noLeak: boolean;
  grant: { id: string; status: GrantStatus | null; validUntil: string | null } | null;
  person: { id: string; trust: string | null; excluded: boolean } | null;
  guidance: string[];
}

export function chatsView(snap: Snapshot, now = new Date().toISOString()): ChatView[] {
  const d = snap.directory;
  return maskDeep(
    d.chats.map((c) => {
      const m = (c.monitoring ?? {}) as Record<string, unknown>;
      const grantId = str(m.grantId);
      const g = grantId ? d.grant(grantId) : null;
      const p = str(c.personId) ? d.person(c.personId as string) : null;
      const excluded = p?.excluded === true;
      const rateCap = m.rateCap as ChatView['rateCap'] | undefined;
      return {
        id: c._id,
        name: excluded ? '(excluded person)' : String(c.name ?? ''),
        type: String(c.type ?? ''),
        kind: str(c.kind),
        waIds: Array.isArray(c.waIds) ? c.waIds.map(String) : [],
        mode: String(m.mode ?? 'off'),
        watchOnly: m.watchOnly === true,
        triage: String(m.triage ?? 'off'),
        rateCap: rateCap ?? null,
        replyPolicy: str(c.replyPolicy),
        noLeak: c.noLeak === true,
        grant: grantId ? { id: grantId, status: grantStatus(g, now), validUntil: g ? iso(g.validUntil) : null } : null,
        person: p ? { id: p._id, trust: str(p.trust), excluded } : null,
        guidance: excluded ? [] : (Array.isArray(c.guidance) ? c.guidance : []).map((t) => clipText(String(t))),
      };
    }),
  );
}

export interface RouteMap {
  chats: { id: string; name: string; mode: string }[];
  sessions: { id: string; name: string; kind: string; online: null }[];
  routes: { id: string; chatId: string; sessionId: string; direction: string; in: string | null; out: string | null; status: string; grant: GrantStatus | null; notifyCarlos: boolean }[];
}

export function routeMap(snap: Snapshot, now = new Date().toISOString()): RouteMap {
  const d = snap.directory;
  const usedChats = new Set(d.routes.map((r) => String(r.chatId)));
  return maskDeep({
    chats: d.chats
      .filter((c) => usedChats.has(c._id))
      .map((c) => {
        const p = str(c.personId) ? d.person(c.personId as string) : null;
        return { id: c._id, name: p?.excluded === true ? '(excluded person)' : String(c.name ?? ''), mode: String((c.monitoring as Record<string, unknown> | undefined)?.mode ?? 'off') };
      }),
    sessions: d.sessions.map((s) => ({ id: s._id, name: String(s.name ?? ''), kind: String(s.kind ?? ''), online: null })),
    routes: d.routes.map((r) => ({
      id: r._id,
      chatId: String(r.chatId),
      sessionId: String(r.sessionId),
      direction: String(r.direction ?? ''),
      in: typeof r.in === 'string' ? clipText(r.in, 200) : null,
      out: typeof r.out === 'string' ? clipText(r.out, 200) : null,
      status: String(r.status ?? ''),
      grant: grantStatus(str(r.grantId) ? d.grant(r.grantId as string) : null, now),
      notifyCarlos: r.notifyCarlos === true,
    })),
  });
}

export interface RuleView {
  id: string;
  action: string;
  priority: number;
  effect: string;
  enabled: boolean;
  locked: boolean;
  description: string | null;
  reason: string;
  when: string[];
  obligations: string[];
  source: string | null;
}

export function rulesView(snap: Snapshot): Record<string, RuleView[]> {
  const out: Record<string, RuleView[]> = {};
  const rules = [...snap.ruleset.rules].sort((a, b) => Number(b.priority) - Number(a.priority) || (a._id < b._id ? -1 : 1));
  for (const r of rules) {
    const action = String(r.action);
    (out[action] ??= []).push({
      id: r._id,
      action,
      priority: Number(r.priority),
      effect: String(r.effect),
      enabled: r.enabled === true,
      locked: r.locked === true,
      description: str(r.description),
      reason: clipText(String(r.reason ?? ''), 300),
      when: plainCondition(r.when),
      obligations: Array.isArray(r.obligations) ? r.obligations.map((o) => (typeof o === 'string' ? o : JSON.stringify(o)).slice(0, 120)) : [],
      source: r.source && typeof r.source === 'object' ? String((r.source as Record<string, unknown>).from ?? '') : null,
    });
  }
  return maskDeep(out);
}

export interface GrantView {
  id: string;
  kind: string;
  status: GrantStatus;
  storedStatus: string;
  scope: string;
  appliesTo: { chatIds: string[]; sessionIds: string[]; personIds: string[] };
  by: { personId: string | null; channel: string | null; at: string | null };
  validFrom: string | null;
  validUntil: string | null;
  revokedAt: string | null;
  supersedes: string | null;
  createdAt: string | null;
}

export function grantsView(snap: Snapshot, now = new Date().toISOString()): GrantView[] {
  const d = snap.directory;
  return maskDeep(
    d.grants.map((g) => {
      const a = (g.appliesTo ?? {}) as Record<string, unknown>;
      const by = (g.by ?? {}) as Record<string, unknown>;
      const ids = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);
      return {
        id: g._id,
        kind: String(g.kind ?? ''),
        status: grantStatus(g, now) ?? 'expired',
        storedStatus: String(g.status ?? ''),
        scope: clipText(String(g.scope ?? ''), 400),
        appliesTo: { chatIds: ids(a.chatIds), sessionIds: ids(a.sessionIds), personIds: ids(a.personIds) },
        by: { personId: str(by.personId), channel: str(by.channel), at: iso(by.at) },
        validFrom: iso(g.validFrom),
        validUntil: iso(g.validUntil),
        revokedAt: iso(g.revokedAt),
        supersedes: str(g.supersedes),
        createdAt: iso(g.createdAt),
      };
    }),
  );
}

export interface PersonView {
  id: string;
  excluded: boolean;
  /** Absent for excluded persons: only their id is shown. */
  name?: string;
  trust?: string;
  role?: string | null;
  phones?: string[];
  waIds?: string[];
  doNotContact?: boolean;
  verified?: boolean;
}
export interface SessionView {
  id: string;
  name: string;
  kind: string;
  trust: string;
  aliases: string[];
  verified: boolean;
  lastSeenAt: string | null;
}

export function peopleView(snap: Snapshot): { persons: PersonView[]; sessions: SessionView[] } {
  const d = snap.directory;
  return maskDeep({
    persons: d.persons.map((p): PersonView => {
      if (p.excluded === true) return { id: p._id, excluded: true };
      return {
        id: p._id,
        excluded: false,
        name: String(p.name ?? ''),
        trust: String(p.trust ?? ''),
        role: str(p.role),
        phones: Array.isArray(p.phones) ? p.phones.map(String) : [],
        waIds: Array.isArray(p.waIds) ? p.waIds.map(String) : [],
        doNotContact: p.doNotContact === true,
        verified: !!p.verified,
      };
    }),
    sessions: d.sessions.map((s) => ({
      id: s._id,
      name: String(s.name ?? ''),
      kind: String(s.kind ?? ''),
      trust: String(s.trust ?? ''),
      aliases: Array.isArray(s.aliases) ? s.aliases.map(String) : [],
      verified: !!s.verified,
      lastSeenAt: iso(s.lastSeenAt),
    })),
  });
}

/** For the reveal action: the one unmasked value, read straight from the database. */
/** The real id behind an id the panel showed masked (persons and chats only); null when none. */
export async function resolveDocId(db: Db, id: string): Promise<string | null> {
  if (!isMaskedId(id)) return id;
  const coll = id.startsWith('person:') ? 'persons' : id.startsWith('chat:') ? 'chats' : null;
  if (!coll) return null;
  const ids = await db.collection<Doc>(coll).find({}, { projection: { _id: 1 } }).map((d) => String(d._id)).toArray();
  return resolveMaskedId(id, ids);
}

export async function revealValue(db: Db, input: { id: string; field: 'phones' | 'waIds' | 'ottis.phone' | 'ottis.waIds'; index: number }): Promise<string | null> {
  if (input.id === 'settings:main') {
    const s = await db.collection<Doc>('settings').findOne({ _id: 'settings:main' }, { projection: { ottis: 1 } });
    const ottis = (s?.ottis ?? {}) as Record<string, unknown>;
    if (input.field === 'ottis.phone') return input.index === 0 && typeof ottis.phone === 'string' ? ottis.phone : null;
    if (input.field === 'ottis.waIds') return Array.isArray(ottis.waIds) && typeof ottis.waIds[input.index] === 'string' ? ottis.waIds[input.index] : null;
    return null;
  }
  const coll = input.id.startsWith('person:') ? 'persons' : input.id.startsWith('chat:') ? 'chats' : null;
  if (!coll || (input.field !== 'phones' && input.field !== 'waIds')) return null;
  if (coll === 'chats' && input.field === 'phones') return null;
  const doc = await db.collection<Doc>(coll).findOne({ _id: input.id }, { projection: { [input.field]: 1, excluded: 1, personId: 1, waIds: 1 } });
  // Excluded persons are never revealed, nor the chats linked to one (by personId or a shared waId).
  if (!doc || doc.excluded === true) return null;
  if (coll === 'chats') {
    const waIds = Array.isArray(doc.waIds) ? doc.waIds.filter((w): w is string => typeof w === 'string') : [];
    const or: Record<string, unknown>[] = [{ waIds: { $in: waIds } }];
    if (typeof doc.personId === 'string') or.push({ _id: doc.personId });
    if (await db.collection<Doc>('persons').countDocuments({ excluded: true, $or: or }, { limit: 1 })) return null;
  }
  const list = doc[input.field];
  return Array.isArray(list) && typeof list[input.index] === 'string' ? (list[input.index] as string) : null;
}

