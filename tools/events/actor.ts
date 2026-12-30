// The actor of an event (docs/phase-2b.md §4.3): never sent by the loop or the model; computed from the stored raw alone, and each kind may come only from its own source.
// A raw without a real `isForwarded: false` counts as forwarded. Anything that does not fit is refused with a code, never guessed.
import type { Db } from 'mongodb';
import { resolveActor } from 'ottis/rules';
import type { AuditActor } from '../call.ts';
import { carlosLineOf } from './carlos.ts';
import type { TalkLine } from './carlos.ts';
import type { Directory, EventDoc, EventKind, EventSource, StoredActor, Trust } from './model.ts';
import { asWaRaw } from './raw.ts';

/** resolveActor's answer (rules/trust.js). It may hold the sender's waId: never store or show that. */
export type Actor = ReturnType<typeof resolveActor>;

const SOURCES: Readonly<Record<EventKind, readonly EventSource[]>> = Object.freeze({
  'wa-message': ['listener', 'injector'],
  'carlos-session': ['tools'],
  'session-request': ['tools'],
  reminder: ['tools'],
  schedule: ['tools'],
});

export interface ActorContext {
  db: Db;
  directory: Directory;
  now: Date;
  /** The events live in ottis_test: only there may an event come from the injector. */
  testDb: boolean;
}

export type ActorResult = { ok: true; actor: Actor; line?: TalkLine } | { ok: false; code: string };

const fail = (code: string): ActorResult => ({ ok: false, code });

/** The actor of a stored event, on this directory. Never throws: a refusal is a code. */
export async function eventActor(event: Pick<EventDoc, 'kind' | 'source' | 'raw' | 'dedupeKey'>, ctx: ActorContext): Promise<ActorResult> {
  const allowed = SOURCES[event.kind];
  if (!allowed || !allowed.includes(event.source)) return fail('bad-source');
  if (event.source === 'injector' && !ctx.testDb) return fail('bad-source');
  const raw = event.raw !== null && typeof event.raw === 'object' && !Array.isArray(event.raw) ? event.raw : null;
  if (!raw) return fail('bad-raw');
  const dir = ctx.directory;
  try {
    switch (event.kind) {
      case 'wa-message': {
        const wa = asWaRaw(raw);
        if (!wa) return fail('bad-raw');
        return { ok: true, actor: resolveActor({ channel: 'whatsapp', waId: wa.sender, forwarded: wa.isForwarded !== false }, dir) };
      }
      case 'carlos-session': {
        const line = await carlosLineOf(ctx.db, event, ctx.now);
        if (!line) return fail('not-carlos');
        return { ok: true, actor: resolveActor({ channel: 'session' }, dir), line };
      }
      case 'session-request': {
        // the bound session's name, by id (an unknown session resolves as external)
        const s = typeof raw.sessionId === 'string' ? dir.session(raw.sessionId) : null;
        return { ok: true, actor: resolveActor({ channel: 'a2a', name: s?.name }, dir) };
      }
      case 'reminder':
      case 'schedule': {
        const sessionId = dir.settings?.ottis?.sessionId;
        if (typeof sessionId !== 'string') return fail('no-ottis-session');
        return { ok: true, actor: resolveActor({ channel: 'system', sessionId }, dir) };
      }
      default:
        return fail('bad-kind');
    }
  } catch {
    // resolveActor throws on Ottis's own a2a name or a sessionId that is not Ottis's
    return fail('actor');
  }
}

/**
 * The actor of a stored event at a step after intake (the event step, an answer's or a hold's run), on the live directory.
 * A listener's message is Carlos's there only if intake sealed it as his, after confirming it with OpenWA
 * (docs/phase-3.md §6): one the directory maps to him only later is refused (`unconfirmed`), never given his trust.
 */
export async function standingActor(event: Pick<EventDoc, 'kind' | 'source' | 'raw' | 'dedupeKey' | 'actor'>, ctx: ActorContext): Promise<ActorResult> {
  const a = await eventActor(event, ctx);
  if (a.ok && event.kind === 'wa-message' && event.source === 'listener' && a.actor.trust === 'carlos-whatsapp' && event.actor?.trust !== 'carlos-whatsapp') return fail('unconfirmed');
  return a;
}

const SLUG = /^[a-z]+(-[a-z]+)*$/;
const ACTOR_ID = /^[a-z]+:[a-z0-9]+(-[a-z0-9]+)*$/;

/** The stored actor: kinds, our ids and flags, never the waId resolveActor may carry. */
export function storedActor(a: Actor): StoredActor {
  return {
    kind: String(a.kind),
    id: typeof a.id === 'string' ? a.id : null,
    trust: a.trust as Trust,
    channel: String(a.channel),
    excluded: a.excluded === true,
  };
}

/** The audit's actor (tools/audit.ts): kind, id and trust, in the audit's shapes. */
export function auditActor(a: Actor): AuditActor {
  const kind = SLUG.test(String(a.kind)) ? String(a.kind) : 'unknown';
  const id = typeof a.id === 'string' && ACTOR_ID.test(a.id) ? a.id : null;
  return { kind, id, trust: a.trust };
}

/** Ottis's own session as an actor (§4.3). Throws when the settings do not name it. */
export function ottisActor(directory: Directory): Actor {
  const sessionId = directory.settings?.ottis?.sessionId;
  if (typeof sessionId !== 'string') throw new TypeError('ottisActor: settings.ottis.sessionId is missing');
  return resolveActor({ channel: 'system', sessionId }, directory);
}

/** The trusts that are the owner's own. */
export const CARLOS_TRUSTS: readonly string[] = Object.freeze(['carlos-whatsapp', 'carlos-session']);
/** The owner's events: their answers may close a question (§6.2). */
export const isCarlosTrust = (trust: string): boolean => CARLOS_TRUSTS.includes(trust);
