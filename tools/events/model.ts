// Events (docs/phase-2b.md §4): the collections, the limits (§4.4), the stored shapes, and the local date and time every writer needs.
import { randomInt } from 'node:crypto';
import list from 'ottis/db/tools-collections.json' with { type: 'json' };
import panelList from 'ottis/db/panel-collections.json' with { type: 'json' };
import type { Actor } from './actor.ts';
import type { ClaimKey } from './claims.ts';

export const EVENTS: string = list.shared.events;
export const ACTIONS: string = list.tools.actions;
export const QUESTIONS: string = list.tools.questions;
export const TALK: string = list.tools.talk;
/** The userId of the talk lines the tools write themselves; a Better Auth id is never this, so the talk poll never reads such a line. */
export const TOOLS_TALK_AUTHOR = 'ottis';
export const USERS: string = panelList.betterAuth.user;
/** The listener's read-only views (migration 0009, docs/phase-3.md §6): Ottis's sent actions, and the events' follow-up fields. The tools read the collections. */
export const LISTEN_SENT_ACTIONS: string = list.views.listenSentActions;
export const LISTEN_EVENTS: string = list.views.listenEvents;

/** The only database whose events may come from the injector (docs/phase-2b.md §4.1). */
export const TEST_DB = 'ottis_test';

/** A lease lasts 10 minutes, renewed by each call (4.4). */
export const LEASE_MS = 10 * 60 * 1000;
/** An event is recent for 24 h after it arrived (4.4). */
export const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** An event that arrived before this is too old to act on (4.4). */
export const cutoff = (now: Date): Date => new Date(now.getTime() - MAX_AGE_MS);
/** How far ahead of now an event's time may be (clock skew); further is refused at intake (bad-time). */
export const MAX_FUTURE_MS = 2 * 60 * 1000;
/** Failed intakes of one event (after it was read) before it fails as intake-error. */
export const INTAKE_ATTEMPTS = 3;
/** The caps per event (4.4): model calls, actions, reads, and one retry after an invalid input. */
export const CAPS = Object.freeze({ modelCalls: 5, actions: 3, reads: 8, inputErrors: 1 });
/** Calls in a row without a known event that raise tools.no-event (4.4). */
export const NO_EVENT_STREAK = 3;
/** seen.messages holds at most this many (migration 0007). */
export const MAX_SEEN = 200;

export const DEFAULT_TIMEZONE = 'UTC';
export const DEFAULT_RETENTION_DAYS = 30;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const EVENT_KINDS = Object.freeze(['wa-message', 'carlos-session', 'session-request', 'reminder', 'schedule'] as const);
export type EventKind = (typeof EVENT_KINDS)[number];
export type EventSource = 'listener' | 'injector' | 'panel' | 'tools';
export type EventStatus = 'new' | 'queued' | 'taken' | 'done' | 'failed' | 'expired' | 'handled';
export const OUTCOME_KINDS = Object.freeze(['acted', 'no_action', 'asked', 'held', 'failed'] as const);
export type OutcomeKind = (typeof OUTCOME_KINDS)[number];
export type Trust = 'carlos-session' | 'carlos-whatsapp' | 'internal-session' | 'allowlisted-person' | 'external';

/** The actor as an event keeps it (4.1: for the audit and the presence rule). Never a WhatsApp id. */
export interface StoredActor {
  kind: string;
  id: string | null;
  trust: Trust;
  channel: string;
  excluded: boolean;
}

/** A message the model was shown under an event, with its chat (5.2, step 4: ids are checked per chat). */
export interface SeenMessage {
  id: string;
  chatId: string;
}

export interface Counters {
  modelCalls: number;
  actions: number;
  reads: number;
  inputErrors: number;
}

export interface EventView {
  event_id: string;
  kind: EventKind;
  time_local: string;
  chat: { id: string; name: string | null; type: 'group' | 'dm' | 'panel' } | null;
  sender: { name: string | null; in_contacts: boolean; from_carlos: boolean } | null;
  addressed: boolean;
  mentions_carlos: boolean;
  forwarded: boolean;
  message: { id: string | null; text: string; quoted: { id: string; text: string; from: string | null } | null; media: { type: string } | null } | null;
  answers_question: Record<string, unknown> | null;
}

export interface EventDoc {
  _id: string;
  kind: EventKind;
  source: EventSource;
  at: Date;
  expiresAt: Date;
  dedupeKey: string;
  raw: Record<string, unknown>;
  status: EventStatus;
  chatId?: string | null;
  actor?: StoredActor;
  addressed?: boolean;
  view?: EventView;
  links?: { questionId?: string; reminderId?: string; approvalId?: string };
  seen?: { messages: SeenMessage[]; chats: unknown[] };
  counters?: Counters;
  lease?: { by: string; until: Date } | null;
  outcome?: { kind: OutcomeKind; code?: string };
  doneAt?: Date;
  /** HMACs only the tools can make (seal.ts): insert for the events they insert, intake once taken in. */
  seal?: { insert?: string; intake?: string };
  /** Inserted by the tools in shadow mode (handlers/shadow.ts): outside shadow nothing acts under it. */
  shadow?: true;
}

/** The stored event as a handler sees it: the fields its intake seal covers plus the tools' own fields that change after intake (seal.ts). */
export type KnownDoc = Pick<EventDoc, '_id' | 'kind' | 'source' | 'dedupeKey' | 'at' | 'raw' | 'chatId' | 'actor' | 'addressed' | 'view' | 'links' | 'seen' | 'counters' | 'status' | 'lease'>;

/** What a handler gets as ctx.event: the stored event, its actor on the live policy, and for act and end calls the key of its claim. */
export interface KnownEvent {
  id: string;
  doc: KnownDoc;
  actor: Actor;
  claim: ClaimKey | null;
}

// --- The directory, as far as events read it (rules/directory.js) ---

export interface ChatDoc {
  _id: string;
  name?: string;
  type?: 'group' | 'dm';
  waIds?: string[];
}
export interface PersonDoc {
  _id: string;
  name?: string;
  waIds?: string[];
  trust?: string;
  excluded?: boolean;
}
export interface SessionDoc {
  _id: string;
  name?: string;
  kind?: string;
}
export interface Directory {
  settings: { timezone?: string; retentionDays?: number; followUpWindowSec?: number; ottis?: { sessionId?: string; waIds?: string[] } } | null;
  carlos: PersonDoc | null;
  chat(id: unknown): ChatDoc | null;
  chatByWaId(id: unknown): ChatDoc | null;
  person(id: unknown): PersonDoc | null;
  personByWaId(id: unknown): PersonDoc | null;
  session(id: unknown): SessionDoc | null;
}

export interface RuleDoc {
  _id: string;
  enabled?: boolean;
  when?: unknown;
}

/** The time zone of the local dates and times: settings.timezone, else a default. */
export function timeZoneOf(directory: Directory | null | undefined): string {
  const tz = directory?.settings?.timezone;
  return typeof tz === 'string' && validZone(tz) ? tz : DEFAULT_TIMEZONE;
}

function validZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** settings.retentionDays (the events' TTL), else 30. */
export function retentionDaysOf(directory: Directory | null | undefined): number {
  const d = directory?.settings?.retentionDays;
  return Number.isSafeInteger(d) && (d as number) > 0 ? (d as number) : DEFAULT_RETENTION_DAYS;
}

function parts(at: Date, timeZone: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  return Object.fromEntries(fmt.formatToParts(at).map((p) => [p.type, p.value]));
}

/** The event's local time ("2026-12-09 10:15 <zone>"), for the user turn (never the system prompt). */
export function localTime(at: Date, timeZone: string): string {
  const p = parts(at, timeZone);
  const place = timeZone === 'Etc/UTC' || timeZone === 'UTC' ? 'UTC' : (timeZone.split('/').pop() as string).replace(/_/g, ' ');
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${place}`;
}

/** localTime with the English weekday after the date ("2026-12-09 Wed 10:15 <zone>"): the form the model sees as time_local. */
export function localTimeDay(at: Date, timeZone: string): string {
  const day = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(at);
  const t = localTime(at, timeZone);
  return `${t.slice(0, 10)} ${day}${t.slice(10)}`;
}

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** evt:<local date as YYYYMMDD>-<10 random letters and digits> (4.1; migration 0007's pattern). */
export function newEventId(at: Date, timeZone: string): string {
  const p = parts(at, timeZone);
  let tail = '';
  for (let i = 0; i < 10; i++) tail += ID_ALPHABET[randomInt(ID_ALPHABET.length)];
  return `evt:${p.year}${p.month}${p.day}-${tail}`;
}

/** The expiry of an event that arrived at `at` (the TTL index removes it then). */
export const expiresAtFor = (at: Date, directory: Directory | null | undefined): Date => new Date(at.getTime() + retentionDaysOf(directory) * DAY_MS);

export const ZERO_COUNTERS: Readonly<Counters> = Object.freeze({ modelCalls: 0, actions: 0, reads: 0, inputErrors: 0 });
