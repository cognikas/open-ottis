// "Ask the engine" (screen 7): builds a request with the core's builders and asks decide(). Never
// writes; the answer is masked and the message text (capped at 500) is never echoed.
import { decide, deliverRequest, messageKey, relayRequest, resolveActor, sendRequest, wakeRequest } from 'ottis/rules';
import { chatTarget, localHour } from 'ottis/rules/facts';
import type { Snapshot } from './policy.ts';
import type { EngineAskInput } from './validate.ts';
import { isMaskedId, maskDeep, resolveMaskedId } from './mask.ts';

export interface EngineAnswer {
  verdict: 'allow' | 'ask' | 'deny';
  ruleId: string;
  reason: string;
  obligations: string[];
  trace: { ruleId: string; priority: number; effect: string; matched: boolean; why?: string }[];
  request: { action: string; actor: { kind: string; id?: string; trust: string; channel: string; excluded: boolean }; target: unknown; message?: unknown; content?: unknown; context: unknown };
}

export class EngineInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EngineInputError';
  }
}

// A WhatsApp id no directory holds (fake, for an unknown sender).
const UNKNOWN_SENDER = '000000000000999@c.us';

type Identity =
  | { channel: 'session' }
  | { channel: 'system' }
  | { channel: 'file' }
  | { channel: 'whatsapp'; waId: string; forwarded: boolean }
  | { channel: 'a2a'; name: string }
  | { channel: 'system'; sessionId: string };

function identityFor(input: EngineAskInput, snap: Snapshot): Identity {
  const d = snap.directory;
  switch (input.actor) {
    case 'special:carlos-session':
      return { channel: 'session' };
    case 'special:system':
      return { channel: 'system' };
    case 'special:file':
      return { channel: 'file' };
    case 'special:unknown':
      if (d.persons.some((p) => Array.isArray(p.waIds) && p.waIds.includes(UNKNOWN_SENDER))) throw new EngineInputError('unknown sender collides');
      return { channel: 'whatsapp', waId: UNKNOWN_SENDER, forwarded: input.forwarded === true };
  }
  if (input.actor.startsWith('person:')) {
    const p = d.person(input.actor);
    if (!p) throw new EngineInputError('no such person');
    const waId = Array.isArray(p.waIds) ? p.waIds.find((w): w is string => typeof w === 'string') : undefined;
    if (!waId) throw new EngineInputError('that person has no WhatsApp id');
    return { channel: 'whatsapp', waId, forwarded: input.forwarded === true };
  }
  const s = d.session(input.actor);
  if (!s) throw new EngineInputError('no such session');
  if (s.kind === 'ottis') return { channel: 'system', sessionId: s._id };
  return { channel: 'a2a', name: String(s.name) };
}

function chatWaId(snap: Snapshot, chatId: string | undefined): { id: string; waId: string; type: string } {
  if (!chatId) throw new EngineInputError('choose a chat');
  const c = snap.directory.chat(chatId);
  if (!c) throw new EngineInputError('no such chat');
  const waId = Array.isArray(c.waIds) ? c.waIds.find((w): w is string => typeof w === 'string') : undefined;
  if (!waId) throw new EngineInputError('that chat has no WhatsApp id');
  return { id: c._id, waId, type: String(c.type) };
}

/** Builds the request the core would build for these facts. */
export function buildRequest(input: EngineAskInput, snap: Snapshot, nowIso: string): Record<string, unknown> {
  const d = snap.directory as never;
  const identity = identityFor(input, snap);
  switch (input.action) {
    case 'wake': {
      if (identity.channel !== 'whatsapp') throw new EngineInputError('wake comes from a WhatsApp sender: choose a person or an unknown sender');
      const chat = chatWaId(snap, input.chat);
      const ottisWaIds = ((snap.directory.settings?.ottis as { waIds?: string[] } | undefined)?.waIds ?? []).filter((w) => typeof w === 'string');
      const kind = input.messageKind ?? 'text';
      const text = (input.text ?? '').slice(0, 500);
      const quoted = 'false_panel_0000000000000000PANELTEST';
      const msg = {
        id: 'false_panel_0000000000000000PANELMSG1',
        chatId: chat.waId,
        from: chat.type === 'group' ? chat.waId : identity.waId,
        ...(chat.type === 'group' ? { author: identity.waId } : {}),
        to: chat.waId,
        type: kind === 'text' ? 'chat' : 'image',
        body: kind === 'media' ? '' : text,
        timestamp: Math.floor(Date.parse(nowIso) / 1000),
        fromMe: input.fromMe === true,
        mentionedJidList: input.mentionsOttis === true ? ottisWaIds.slice(0, 1) : [],
        ...(input.quotesOttis === true ? { quotedMessage: { id: quoted } } : {}),
      };
      return wakeRequest({ msg, sentKeys: input.quotesOttis === true ? [messageKey(quoted)] : [], isFollowUp: input.followUp === true }, d, nowIso);
    }
    case 'deliver': {
      if (identity.channel !== 'whatsapp') throw new EngineInputError('deliver comes from a WhatsApp sender: choose a person or an unknown sender');
      const chat = chatWaId(snap, input.chat);
      return deliverRequest(
        {
          chat: chat.id,
          sender: identity.waId,
          paused: input.paused === true,
          rateLimited: input.rateLimited && input.rateLimited !== 'none' ? input.rateLimited : null,
          triageVerdict: input.triageVerdict && input.triageVerdict !== 'none' ? input.triageVerdict : null,
        },
        d,
        nowIso,
      );
    }
    case 'relay': {
      const chat = chatWaId(snap, input.chat);
      if (!input.session) throw new EngineInputError('choose a session');
      return relayRequest(
        {
          identity,
          chat: chat.id,
          session: input.session,
          online: input.online === true,
          content: { hasSecrets: input.hasSecrets === true, kind: input.contentKind ?? 'text', urgent: input.urgent === true },
        },
        d,
        nowIso,
      );
    }
    case 'send': {
      const chat = chatWaId(snap, input.chat);
      return sendRequest(
        {
          identity,
          chat: chat.id,
          ottisRunning: input.ottisRunning === true,
          content: { hasSecrets: input.hasSecrets === true, kind: input.contentKind ?? 'text', urgent: input.urgent === true },
          carlosActiveInSession: input.carlosActiveInSession === true,
          replyToAddressed: input.replyToAddressed === true,
        },
        d,
        nowIso,
      );
    }
    case 'change-config':
      return {
        action: 'change-config',
        actor: resolveActor(identity, d),
        target: { kind: 'config', config: { kind: input.configKind ?? 'chat' } },
        context: { now: nowIso, localHour: localHour(nowIso, d) },
      };
    case 'wa-admin': {
      const chat = input.chat ? snap.directory.chat(input.chat) : null;
      if (input.chat && !chat) throw new EngineInputError('no such chat');
      return {
        action: 'wa-admin',
        actor: resolveActor(identity, d),
        target: chat ? chatTarget(chat, chat._id, d, nowIso) : { kind: 'config', config: { kind: 'settings' } },
        context: { now: nowIso, localHour: localHour(nowIso, d) },
      };
    }
  }
}

/** Asks the engine. The returned request has no message text and no WhatsApp ids. */
/** The real ids behind ids the panel showed masked (mask.ts, maskId). */
function unmask(input: EngineAskInput, snap: Snapshot): EngineAskInput {
  const d = snap.directory;
  const ids = (list: { _id: string }[]) => list.map((x) => x._id);
  const real = (given: string | undefined, candidates: string[], what: string): string | undefined => {
    if (given === undefined || !isMaskedId(given)) return given;
    const id = resolveMaskedId(given, candidates);
    if (id === null) throw new EngineInputError(`no such ${what}`);
    return id;
  };
  return {
    ...input,
    actor: real(input.actor, [...ids(d.persons), ...ids(d.sessions)], 'sender') as EngineAskInput['actor'],
    chat: real(input.chat, ids(d.chats), 'chat'),
    session: real(input.session, ids(d.sessions), 'session'),
  };
}

export function askEngine(given: EngineAskInput, snap: Snapshot, now = new Date()): EngineAnswer {
  const input = unmask(given, snap);
  const nowIso = input.at ? new Date(Date.parse(input.at)).toISOString() : now.toISOString();
  let request: Record<string, unknown>;
  try {
    request = buildRequest(input, snap, nowIso);
  } catch (err) {
    if (err instanceof EngineInputError) throw err;
    throw new EngineInputError('those facts do not make a request the engine accepts');
  }
  const decision = decide(request, snap.ruleset) as {
    verdict: EngineAnswer['verdict'];
    ruleId: string;
    reason: string;
    obligations: unknown[];
    trace: EngineAnswer['trace'];
  };
  const actor = request.actor as EngineAnswer['request']['actor'] & { waId?: string; verified?: boolean };
  const message = request.message as Record<string, unknown> | undefined;
  return maskDeep({
    verdict: decision.verdict,
    ruleId: decision.ruleId,
    reason: decision.reason,
    obligations: decision.obligations.map((o) => (typeof o === 'string' ? o : JSON.stringify(o)).slice(0, 120)),
    trace: decision.trace.map((t) => ({ ruleId: t.ruleId, priority: t.priority, effect: t.effect, matched: t.matched, ...(t.why ? { why: t.why } : {}) })),
    request: {
      action: String(request.action),
      actor: { kind: actor.kind, ...(actor.id ? { id: actor.id } : {}), trust: actor.trust, channel: actor.channel, excluded: actor.excluded === true },
      target: request.target,
      ...(message ? { message: { ...message, ...(message.text === undefined ? {} : { text: '<text>' }) } } : {}),
      ...(request.content ? { content: request.content } : {}),
      context: request.context,
    },
  });
}
