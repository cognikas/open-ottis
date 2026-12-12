// Rule conditions in plain words, for the Rules screen (the language: docs/phase-1.md §2). Pure: no
// I/O.

const LABELS: Record<string, string> = {
  'actor.trust': 'the sender’s trust',
  'actor.id': 'the sender',
  'actor.excluded': 'the sender is excluded',
  'actor.kind': 'the sender’s kind',
  'actor.channel': 'the channel',
  'actor.verified': 'the sender is verified',
  'content.hasSecrets': 'the content has secrets',
  'content.urgent': 'the content is urgent',
  'content.kind': 'the content kind',
  'context.carlosActiveInSession': 'Carlos is active in the session',
  'context.grantKinds': 'the active grants',
  'context.localHour': 'the local hour',
  'context.ottisRunning': 'Ottis is running',
  'context.paused': 'Ottis is paused',
  'context.rateLimited': 'a rate limit is full',
  'context.replyToAddressed': 'it replies to a message addressed to Ottis',
  'context.route.in': 'the route lets messages in',
  'context.route.out': 'the route lets messages out',
  'context.triageVerdict': 'the triage verdict',
  'context.wakeReason': 'the wake reason',
  'message.ageSec': 'the message age (seconds)',
  'message.followUp': 'the message is a follow-up',
  'message.fromMe': 'the message is from Ottis’s own number',
  'message.hasText': 'the message has text',
  'message.kind': 'the message kind',
  'message.quotesOttis': 'the message quotes Ottis',
  'message.mentionsOttis': 'the message mentions Ottis',
  'message.text': 'the message text',
  'message.trivial': 'the message is trivial',
  'message.type': 'the message type',
  'target.chat.mode': 'the chat’s monitoring mode',
  'target.chat.replyPolicy': 'the chat’s reply policy',
  'target.chat.triage': 'the chat’s triage',
  'target.chat.watchOnly': 'the chat is watch-only',
  'target.chat.known': 'the chat is known',
  'target.kind': 'the target kind',
  'target.person': 'the target person',
  'target.person.doNotContact': 'the target person is do-not-contact',
  'target.session.known': 'the session is known',
  'target.session.online': 'the session is online',
  'target.config.kind': 'the configuration kind',
};

type Leaf = { path?: unknown; op?: unknown; value?: unknown; flags?: unknown };
type Cond = Leaf & { all?: unknown; any?: unknown; not?: unknown };

function value(v: unknown): string {
  if (typeof v === 'string') return `“${v.length > 60 ? `${v.slice(0, 57)}...` : v}”`;
  if (Array.isArray(v)) return v.map(value).join(', ');
  if (v === null) return 'nothing';
  return String(v);
}


export function plainLeaf(leaf: Leaf): string {
  const path = typeof leaf.path === 'string' ? leaf.path : '?';
  const label = LABELS[path] ?? path;
  // A labelled boolean ("the session is online") reads as a statement, true or not.
  const flag = path in LABELS && typeof leaf.value === 'boolean';
  const v = leaf.value;
  switch (leaf.op) {
    case 'eq':
      if (flag) return v ? label : `not: ${label}`;
      return `${label} is ${value(v)}`;
    case 'ne':
      if (flag) return v ? `not (or unknown): ${label}` : `${label} (or unknown)`;
      return `${label} is not ${value(v)}`;
    case 'in':
      return `${label} is one of ${value(v)}`;
    case 'nin':
      return `${label} is none of ${value(v)}`;
    case 'gt':
      return `${label} is over ${value(v)}`;
    case 'gte':
      return `${label} is ${value(v)} or more`;
    case 'lt':
      return `${label} is under ${value(v)}`;
    case 'lte':
      return `${label} is ${value(v)} or less`;
    case 'exists':
      return v === true ? `${label} is known` : `${label} is unknown`;
    case 'contains':
      return `${label} include ${value(v)}`;
    case 'matches':
      return `${label} matches the pattern /${typeof v === 'string' ? v.slice(0, 80) : '?'}/${typeof leaf.flags === 'string' ? leaf.flags : ''}`;
    default:
      return `${label} ${String(leaf.op)} ${value(v)}`;
  }
}

function render(cond: unknown, depth: number): string {
  if (depth > 8 || cond === null || typeof cond !== 'object') return '(malformed)';
  const c = cond as Cond;
  if (Array.isArray(c.all)) return c.all.length === 0 ? 'always' : c.all.map((x) => render(x, depth + 1)).join(' and ');
  if (Array.isArray(c.any)) return c.any.length === 0 ? 'never' : `(${c.any.map((x) => render(x, depth + 1)).join(' or ')})`;
  if ('not' in c) return `not (${render(c.not, depth + 1)})`;
  return plainLeaf(c);
}

/** One line per top-level condition; an empty `all` is "always". */
export function plainCondition(cond: unknown): string[] {
  if (cond !== null && typeof cond === 'object' && Array.isArray((cond as Cond).all)) {
    const all = (cond as { all: unknown[] }).all;
    return all.length === 0 ? ['always'] : all.map((x) => render(x, 1));
  }
  return [render(cond, 0)];
}
