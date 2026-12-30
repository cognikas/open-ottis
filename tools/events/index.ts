// Events in the tools service (docs/phase-2b.md §3, §4, §7): intake, actor, view, seen, caps, idempotency, the loop's routes and the seal.
// No production endpoint injects events; the tools' own events go in through insertToolEvent (sealed).
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { Route } from '../app.ts';
import type { AuditWriter } from '../audit.ts';
import type { EventHooks } from '../call.ts';
import type { OpenWa, OpenWaMode } from '../openwa/types.ts';
import type { PolicyHolder } from '../policy.ts';
import { createEventHooks } from './calls.ts';
import { createIntake } from './intake.ts';
import type { Intake, MatchQuestion } from './intake.ts';
import { eventRoutes } from './routes.ts';
import { sealKeyFrom } from './seal.ts';

export type { KnownDoc, KnownEvent } from './model.ts';
export type { ClaimKey } from './claims.ts';
export { updateClaim } from './claims.ts';
export { ottisActor, isCarlosTrust } from './actor.ts';
export type { Actor } from './actor.ts';
export type { MatchQuestion, QuestionMatch } from './intake.ts';
export { addSeen, isSeen } from './seen.ts';
export type { SeenStored } from './seen.ts';
export { sealedForInsert, sealKeyFrom } from './seal.ts';
export { insertToolEvent } from './insert.ts';
export type { ToolEvent, ToolInsert } from './insert.ts';
export type { SealKey } from './seal.ts';

export interface EventsDeps {
  db: () => Db;
  policy: PolicyHolder;
  raise: RaiseAlert;
  audit: AuditWriter;
  /** The audit key (secret tools_audit_key), read on each use: the seal key is derived from it. */
  hashKey: () => string;
  now?: () => Date;
  /** Intake step 4 (docs/phase-2b.md §6.2); none until set. */
  matchQuestion?: MatchQuestion;
  /** OTTIS_OPENWA_MODE: in shadow each claim and each event the tools insert is stamped. */
  mode: OpenWaMode;
  /** The OpenWA adapter for the mode: intake confirms a listener's Carlos message with it (docs/phase-3.md §6). */
  openwa: OpenWa;
}

export interface Events {
  hooks: EventHooks;
  routes: Route[];
  intake: Intake;
}

export function createEvents(deps: EventsDeps): Events {
  const sealKey = sealKeyFrom(deps.hashKey);
  const { db, policy, raise, audit } = deps;
  return {
    hooks: createEventHooks({ db, policy, raise, audit, sealKey, mode: deps.mode }),
    routes: eventRoutes({ db, audit, raise, sealKey }),
    intake: createIntake({ db, policy, audit, sealKey, now: deps.now, matchQuestion: deps.matchQuestion, mode: deps.mode, openwa: deps.openwa }),
  };
}
