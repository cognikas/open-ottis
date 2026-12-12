// resolveActor(identity, directory) -> request actor (docs/phase-1.md §4). Trust comes from the channel and
// the identity behind it, never from content.
import { WA_ID_RE } from './schemas.js';

/**
 * @param {object} identity  {channel: 'session' | 'whatsapp' | 'a2a' | 'system' | 'file', ...}: waId and
 *   forwarded (real boolean) for whatsapp, name for a2a (Ottis's own session is refused), sessionId for system (Ottis's own session only; anything else throws)
 * @param directory  from buildDirectory
 * @returns {{kind, id?, trust, channel, waId?, excluded, verified?}}
 */
export function resolveActor(identity, directory) {
  const channel = identity?.channel;
  switch (channel) {
    case 'session': {
      const carlos = directory.carlos;
      return { kind: 'person', ...(carlos ? { id: carlos._id } : {}), trust: 'carlos-session', channel, excluded: false };
    }
    case 'whatsapp': {
      const { waId, forwarded = false } = identity;
      if (typeof forwarded !== 'boolean') throw new TypeError('resolveActor: forwarded must be a boolean');
      const p = directory.personByWaId(waId);
      return {
        kind: 'person',
        ...(p ? { id: p._id } : {}),
        trust: p && !forwarded ? p.trust : 'external',
        channel,
        ...(typeof waId === 'string' && WA_ID_RE.test(waId) ? { waId } : {}),
        excluded: p?.excluded === true,
        verified: !!p?.verified,
      };
    }
    case 'a2a': {
      const s = directory.sessionByName(identity.name);
      if (s?.kind === 'ottis') throw new TypeError(`resolveActor: a2a may not claim Ottis's own session (${JSON.stringify(identity.name)})`);
      return { kind: 'session', ...(s ? { id: s._id } : {}), trust: s ? s.trust : 'external', channel, excluded: false, verified: !!s?.verified };
    }
    case 'system': {
      if (identity.sessionId === undefined) return { kind: 'system', id: 'system:ottis', trust: 'internal-session', channel, excluded: false };
      const s = directory.session(identity.sessionId);
      if (s?.kind !== 'ottis') throw new TypeError(`resolveActor: ${JSON.stringify(identity.sessionId)} is not Ottis's own session`);
      return { kind: 'session', id: s._id, trust: 'internal-session', channel, excluded: false, verified: !!s.verified };
    }
    case 'file':
      return { kind: 'system', trust: 'external', channel, excluded: false };
    default:
      throw new TypeError(`resolveActor: unknown channel ${JSON.stringify(channel)}`);
  }
}
