// The recipient guard (docs/phase-2b.md §5.3): who a send or relay may go to under this event, before any
// content check or engine request. Pure. Anything not allowed is recipient-not-allowed, pointing to
// ask_carlos. send_message to the owner's own chats is refused from anyone but the owner.
import { toolError } from '../errors.ts';
import type { ToolResult } from '../errors.ts';
import type { KnownEvent } from '../events/model.ts';
import { namesIn } from './content.ts';
import { carlosText } from './facts.ts';
import type { SendChat, SendDirectory, SendSession } from './facts.ts';
import { isOwnChat } from './ids.ts';
import type { ResolvedChat } from './ids.ts';

export type Via = 'event-chat' | 'named' | 'carlos-own' | 'question' | 'ref' | 'route-in';
export type GuardResult = { ok: true; via: Via } | { ok: false; result: ToolResult };

export type GuardTarget = { kind: 'chat'; chat: ResolvedChat } | { kind: 'session'; session: SendSession };

export interface GuardInput {
  tool: 'send_message' | 'relay';
  event: KnownEvent;
  dir: SendDirectory;
    /** True for the owner's own events. */
  carlosEvent: boolean;
  target: GuardTarget;
    /** relay: the chat the message is in. */
  fromChat?: ResolvedChat;
    /** The chat id the question this event answers would send to, if still unused. */
  questionTarget?: string | null;
    /** ISO time, for routes. */
  now: string;
}

const NOT_ALLOWED = toolError('recipient-not-allowed', 'That recipient is not allowed under this event; ask Carlos first.', 'ask_carlos');
const USE_ASK = toolError('recipient-not-allowed', 'Carlos is not reached with send_message under this event: use ask_carlos, or add_pending when nothing needs his answer now.', 'ask_carlos');

const ok = (via: Via): GuardResult => ({ ok: true, via });
const no = (result: ToolResult = NOT_ALLOWED): GuardResult => ({ ok: false, result });

export const isCarlosChat = (chat: SendChat | null): boolean => chat?.monitoring?.mode === 'carlos';

/** The directory's own view of a resolved chat, or null outside the directory. */
export const sendChatOf = (dir: SendDirectory, t: ResolvedChat): SendChat | null => (t.chat ? dir.chat(t.chat._id) : null);

/** A chat named in the owner's text: its own name, or the name of the person it is with. */
function named(text: string, chat: SendChat, dir: SendDirectory): boolean {
  if (namesIn(text, chat.name)) return true;
  const person = chat.personId ? dir.person(chat.personId) : null;
  return typeof person?.name === 'string' && namesIn(text, person.name);
}

/** An active route that carries this chat's messages in to the session. */
function routeIn(dir: SendDirectory, chat: ResolvedChat | undefined, session: SendSession, now: string): boolean {
  if (!chat?.chat) return false;
  const r = dir.activeRoute(chat.chat._id, session._id, now);
  return r !== null && (r.direction === 'in' || r.direction === 'both');
}

export function recipientGuard(g: GuardInput): GuardResult {
  const kind = g.event.doc.kind;
  if (kind === 'schedule' || kind === 'session-request') return no();

  if (g.carlosEvent) {
    const text = carlosText(g.event.doc);
    if (g.target.kind === 'session') {
      const s = g.target.session;
      if ([s.name, ...(s.aliases ?? [])].some((n) => namesIn(text, n))) return ok('named');
      return routeIn(g.dir, g.fromChat, s, g.now) ? ok('route-in') : no();
    }
    const t = g.target.chat;
    const chat = sendChatOf(g.dir, t);
    if (isOwnChat(g.event, t)) return ok('event-chat');
    if (t.ref !== null) return ok('ref');
    if (isCarlosChat(chat)) return ok('carlos-own');
    if (chat && named(text, chat, g.dir)) return ok('named');
    if (chat && g.questionTarget === chat._id) return ok('question');
    return no();
  }

  if (g.target.kind === 'session') {
        // Only a relay of the event's own chat, over a route in from it.
    if (kind !== 'wa-message' || g.tool !== 'relay' || !g.fromChat || !isOwnChat(g.event, g.fromChat)) return no();
    return routeIn(g.dir, g.fromChat, g.target.session, g.now) ? ok('route-in') : no();
  }
  const t = g.target.chat;
  const own = isOwnChat(g.event, t);
  if (g.tool === 'send_message' && isCarlosChat(sendChatOf(g.dir, t)) && !(kind === 'reminder' && own)) return no(USE_ASK);
  return own ? ok('event-chat') : no();
}
