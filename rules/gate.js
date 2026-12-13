// Gate request builders (docs/phase-1.md §5): `wake` (does a message wake Ottis) and `deliver` (after a
// wake allow: pause, caps, triage). The verdicts live in the rules (rules/defaults/); this file only computes facts.
import { resolveActor } from './trust.js';
import { actorPersonId, chatTarget, grantKinds, isoNow, localHour, lookupChat, optionalBoolean, requireBoolean } from './facts.js';

// Adjacent "lol"s are one chain (inner l-runs of 2 or more), so every text has a single parse.
const LAUGH_ONLY = /^(?:j+a+|j+e+|j+i+|h+a+|h+e+|x+d+|l+o+(?:l{2,}o+)*l+(?!l)|js+|:v|[\s!¡?¿.,~])+$/i;
const EMOJI_OR_PUNCT = /[\uFE0F\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\s\p{P}\p{S}]/gu;

// WhatsApp serialized ids look like "true_<chat>_<KEY>_<participant>"; the hex KEY is stable across forms
export function messageKey(id) {
  if (!id || typeof id !== 'string') return null;
  const part = id.split('_').find((p) => /^[0-9A-F]{12,}$/i.test(p));
  return (part || id).toUpperCase();
}

export function toSeconds(ts) {
  if (typeof ts !== 'number') return null;
  return ts > 1e11 ? Math.floor(ts / 1000) : ts;
}

export function isTrivial(body) {
  const text = body.trim();
  if (text.replace(EMOJI_OR_PUNCT, '') === '') return true; // emoji / punctuation only
  return LAUGH_ONLY.test(text);
}

// An image with a caption: OpenWA puts the caption in body; it goes through the same checks as a text.
export function isCaptionedImage(msg) {
  return String(msg.type || '').toLowerCase() === 'image' && typeof msg.body === 'string' && msg.body.trim() !== '';
}

const MAX_TEXT = 65536; // request.schema.json message.text maxLength

/**
 * Builds the `wake` request for an incoming OpenWA message.
 * @param {{msg: unknown, sentKeys?: Set<string>|string[], isFollowUp?: boolean|((chatWaId, senderWaId) => boolean)}} input
 *   sentKeys: messageKey() of the messages Ottis sent; isFollowUp: the conversation-window answer
 * @param directory  from buildDirectory
 * @param {string} now  ISO time
 */
export function wakeRequest(input, directory, now) {
  const { msg, sentKeys, isFollowUp } = input ?? {};
  if (msg === null || typeof msg !== 'object') throw new TypeError('wakeRequest: input.msg must be the OpenWA message');
  const nowIso = isoNow(now);
  const nowSec = Math.floor(Date.parse(nowIso) / 1000);
  const chatWaId = msg.chatId || (msg.fromMe ? msg.to : msg.from) || '';
  const sender = msg.author || msg.from;
  const chat = lookupChat(directory, chatWaId);
  // a forwarded message never carries the sender's trust; any truthy isForwarded counts
  const actor = resolveActor({ channel: 'whatsapp', waId: sender, forwarded: !!msg.isForwarded }, directory);

  const type = (String(msg.type || '').toLowerCase() || 'unknown').slice(0, 40);
  const kind = type === 'text' || type === 'chat' ? 'text' : isCaptionedImage(msg) ? 'captioned-image' : 'media';
  // media bodies are never read as text
  const body = kind !== 'media' && typeof msg.body === 'string' ? msg.body.slice(0, MAX_TEXT) : '';
  const hasText = body.trim() !== '';
  const ts = toSeconds(msg.timestamp);
  const quotedKey = messageKey(msg.quotedMessage && msg.quotedMessage.id);
  const keys = sentKeys instanceof Set ? sentKeys : new Set(sentKeys || []);
  const ottisWaIds = directory.settings?.ottis?.waIds ?? [];
  const mentioned = Array.isArray(msg.mentionedJidList) ? msg.mentionedJidList : [];

  const message = {
    type,
    kind,
    hasText,
    ...(kind !== 'media' ? { text: body } : {}),
    trivial: hasText && isTrivial(body),
    ...(ts !== null && Number.isFinite(ts) ? { ageSec: nowSec - ts } : {}),
    fromMe: !!msg.fromMe,
    quotesOttis: !!quotedKey && keys.has(quotedKey),
    mentionsOttis: ottisWaIds.some((id) => mentioned.includes(id)),
    followUp: typeof isFollowUp === 'function' ? isFollowUp(chatWaId, sender) === true : optionalBoolean(isFollowUp, 'input.isFollowUp', 'wakeRequest'),
  };

  return {
    action: 'wake',
    actor,
    target: chatTarget(chat, chatWaId, directory, nowIso),
    message,
    context: {
      now: nowIso,
      localHour: localHour(nowIso, directory),
      grantKinds: grantKinds(directory, nowIso, { chatIds: chat ? [chat._id] : [], personIds: [actorPersonId(actor)] }),
    },
  };
}

const RATE_LIMITS = new Set(['per-chat', 'per-sender', 'global']);

/**
 * Builds the `deliver` request, asked after a wake allow.
 * @param {{chat: string, sender?: string, wakeReason?: string, paused: boolean,
 *   rateLimited?: 'per-chat'|'per-sender'|'global'|null, triageVerdict?: 'wake'|'skip'|null}} input
 */
export function deliverRequest(input, directory, now) {
  const nowIso = isoNow(now);
  const paused = requireBoolean(input.paused, 'input.paused', 'deliverRequest');
  if (input.rateLimited != null && !RATE_LIMITS.has(input.rateLimited)) {
    throw new TypeError(`deliverRequest: rateLimited must be one of ${[...RATE_LIMITS].join(', ')}`);
  }
  const chat = lookupChat(directory, input.chat);
  return {
    action: 'deliver',
    actor: resolveActor({ channel: 'whatsapp', waId: input.sender }, directory),
    target: chatTarget(chat, input.chat, directory, nowIso),
    context: {
      now: nowIso,
      localHour: localHour(nowIso, directory),
      paused,
      ...(input.rateLimited != null ? { rateLimited: input.rateLimited } : {}),
      ...(input.triageVerdict != null ? { triageVerdict: input.triageVerdict } : {}),
      ...(input.wakeReason != null ? { wakeReason: String(input.wakeReason).slice(0, 100) } : {}),
    },
  };
}
