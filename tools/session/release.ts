// Relays held because their session was offline (rule:relay.session-offline), released when it reads its inbox (docs/phase-2b.md §6.1): after a read has answered they are decided again (redecide, mode original, audited as action.redecided by release).
// At most RELEASES_PER_READ a read, oldest first, within the session's per-recipient window (limits.ts); one pass per session at a time; with the Stop switch off nothing is decided. Other holds with no end time are never released automatically.
import type { Db } from 'mongodb';
import { auditOutcome } from '../audit.ts';
import type { AuditWriter } from '../audit.ts';
import { ACTIONS } from '../events/model.ts';
import type { Directory } from '../events/model.ts';
import type { SealKey } from '../events/seal.ts';
import { RATE_STATUSES, TARGET_MAX, TARGET_WINDOW_MS } from '../handlers/limits.ts';
import { knownEventOf } from '../handlers/match.ts';
import { notShadowWork } from '../handlers/shadow.ts';
import { NOT_WAITING_MESSAGE, redecide } from '../handlers/send.ts';
import type { SendDeps } from '../handlers/send.ts';
import type { PolicyHolder } from '../policy.ts';
import { ottisRunning } from '../state.ts';

/** The relay rule that holds a relay while its session is offline (rules/defaults/relay.json). */
export const OFFLINE_RULE = 'rule:relay.session-offline';
/** Held relays decided again per inbox read. */
export const RELEASES_PER_READ = 20;

export interface InboxReleaseDeps {
  db: () => Db;
  /** The sends' deps, with onAsk (a relay decided again may ask the owner). */
  send: SendDeps;
  audit: AuditWriter;
  policy: PolicyHolder;
  sealKey: SealKey;
  now?: () => Date;
}

export function createInboxRelease(deps: InboxReleaseDeps) {
  const now = deps.now ?? (() => new Date());
  const running = new Map<string, Promise<number>>();

  async function pass(sessionId: string): Promise<number> {
    const state = deps.policy.state();
    if (!state.ok || !state.snapshot) return 0; // nothing is decided without the live policy
    const policy = state.snapshot;
    const db = deps.db();
    if (!(await ottisRunning(() => db))) return 0;
    const at = now();
    const actions = db.collection<Record<string, unknown>>(ACTIONS);
    // What the session's window still takes (the count limits.ts makes for each of them).
    const recent = await actions.countDocuments({ chatId: sessionId, limitAt: { $gte: new Date(at.getTime() - TARGET_WINDOW_MS) }, status: { $in: RATE_STATUSES } } as never);
    const room = Math.min(RELEASES_PER_READ, TARGET_MAX - recent);
    if (room <= 0) return 0;
    // Outside shadow mode, one held in shadow is never released (the scheduler expires it).
    const held = await actions
      .find({ status: 'held', tool: 'relay', ruleId: OFFLINE_RULE, chatId: sessionId, 'proposed.to.kind': 'session', 'proposed.to.id': sessionId, ...notShadowWork(deps.send.mode) } as never, { projection: { eventId: 1, toolUseId: 1 } })
      .sort({ at: 1 })
      .limit(room)
      .toArray();
    let released = 0;
    for (const a of held) {
      const action = { eventId: String(a.eventId), toolUseId: String(a.toolUseId) };
      try {
        const event = await knownEventOf(db, action.eventId, { sealKey: deps.sealKey, directory: policy.directory as Directory, now: at });
        if (!event) continue; // it expires with its 24 h
        const res = await redecide(deps.send, { action, event, as: { mode: 'original' }, policy, now: at });
        const r = res.result;
        if (r.is_error && r.content.message === NOT_WAITING_MESSAGE) continue; // another pass took it: that one audits
        await deps
          .audit({
            at,
            type: 'action.redecided',
            eventId: action.eventId,
            toolUseId: action.toolUseId,
            by: 'release',
            refId: null,
            answerEventId: null,
            actor: res.audit?.actor ?? null,
            verdict: res.audit?.verdict ?? null,
            ruleId: res.audit?.ruleId ?? null,
            outcome: auditOutcome(r, res.audit),
            error: r.is_error ? r.content.error : null,
            targetChatId: res.audit?.targetChatId ?? null,
            messageIds: res.audit?.messageIds ?? [],
          })
          .catch(() => undefined);
        released += 1;
      } catch {
        console.error('ottis-tools: releasing a relay held for an offline session failed');
      }
    }
    return released;
  }

  return {
    /** After a session's inbox read has answered: decides its held relays again, one pass per session at a time. How many were decided; never throws. */
    kick(sessionId: string): Promise<number> {
      const open = running.get(sessionId);
      if (open) return open;
      const p = pass(sessionId)
        .catch(() => {
          console.error('ottis-tools: the held relays of a session could not be read');
          return 0;
        })
        .finally(() => running.delete(sessionId));
      running.set(sessionId, p);
      return p;
    },
    /** Waits for the passes running now (tests; the service's stop). */
    async idle(): Promise<void> {
      await Promise.all([...running.values()]);
    },
  };
}
