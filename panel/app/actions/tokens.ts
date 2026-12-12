'use server';

// Tokens (screen 9): create (critical), revoke own, revoke any, kill switch.
import { auth } from '../../lib/server/auth-next.ts';
import { liveDb } from '../../lib/server/db.ts';
import { requireAction, runAction } from '../../lib/server/guard.ts';
import type { ActionResult } from '../../lib/server/guard.ts';
import { createToken, killSwitch, revokeToken } from '../../lib/server/token-service.ts';
import { lifetimeLimits } from '../../lib/server/tokens.ts';
import type { PlanRefusal } from '../../lib/server/tokens.ts';
import { parse } from '../../lib/server/validate.ts';

const PROBLEMS: Record<PlanRefusal, string> = {
  kind: 'Unknown token kind.',
  lifetime: `That lifetime is over the limit for this kind (${lifetimeLimits()}).`,
  'owner-role': 'Your role cannot hold tokens.',
  'no-scopes': 'Choose at least one scope.',
  'duplicate-scope': 'A scope was listed twice.',
  'reserved-scope': 'That scope is reserved for a later stage.',
  'not-grantable': 'That scope can never be on a token.',
  'kind-scope': 'That scope is not allowed on this kind of token.',
  'beyond-role': 'That kind or scope is beyond your role.',
  purpose: 'Describe the one purpose of this token (3 characters or more).',
  'purpose-taken': 'You already have an active token for that purpose.',
  'session-unexpected': 'Only a session token is bound to a session.',
  'session-required': 'Choose the session this token is for.',
  'session-binding': 'That session does not exist, or is not an internal Claude session.',
  'session-ottis': "A session token can never be bound to Ottis's own session (that is the loop token's).",
  'ottis-session': "Ottis's own session is not set in the settings, or its session document is missing.",
  'loop-active': 'A loop token is already active: revoke it first (one at a time).',
};

type Created = { key: string | null; problem: string | null };
export type CreateTokenResult = ActionResult<Created>;

/** The raw key is in the result once; it is never stored or logged. */
export async function createTokenAction(raw: unknown): Promise<CreateTokenResult> {
  return runAction<Created>(async () => {
    const viewer = await requireAction('tokens:own', { critical: 'tokens:create' });
    const input = parse('tokenCreate', raw);
    const r = await createToken(auth(), await liveDb(), { userId: viewer.userId, role: viewer.role }, input);
    if (!r.ok) return { ok: true, key: null, problem: PROBLEMS[r.why] ?? 'That token was not accepted.' };
    return { ok: true, key: r.key, problem: null };
  });
}

export async function revokeOwnTokenAction(tokenId: unknown): Promise<ActionResult<{ revoked: boolean }>> {
  return runAction(async () => {
    const viewer = await requireAction('tokens:own');
    const input = parse('tokenId', { tokenId });
    const revoked = await revokeToken(auth(), await liveDb(), { userId: viewer.userId, role: viewer.role }, input.tokenId, false);
    return { ok: true, revoked };
  });
}

export async function revokeAnyTokenAction(tokenId: unknown): Promise<ActionResult<{ revoked: boolean }>> {
  return runAction(async () => {
    const viewer = await requireAction('tokens:revoke-any');
    const input = parse('tokenId', { tokenId });
    const revoked = await revokeToken(auth(), await liveDb(), { userId: viewer.userId, role: viewer.role }, input.tokenId, true);
    return { ok: true, revoked };
  });
}

export async function killSwitchAction(confirm: unknown): Promise<ActionResult<{ count: number }>> {
  return runAction(async () => {
    const viewer = await requireAction('tokens:kill-switch', { critical: 'tokens:kill-switch' });
    parse('killSwitch', { confirm });
    const count = await killSwitch(auth(), await liveDb(), { userId: viewer.userId, role: viewer.role });
    return { ok: true, count };
  });
}
