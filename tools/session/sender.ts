// Who wrote a message relayed to a session (docs/phase-2b.md §6.3): a name, a masked number as the panel masks one
// (panel/lib/server/mask.ts; tests/tools/session-sender.test.js keeps the two equal), or "Unknown sender"; never a WhatsApp id.
import { isExcludedSender, safeName, senderName, UNKNOWN_SENDER } from '../names.ts';
import type { WaMessage } from '../openwa/types.ts';
import type { SendDirectory } from '../handlers/facts.ts';

const BULLETS = '•••';
/** A masked number, as maskNumber writes one. */
export const MASKED_NUMBER = /^••• ••• [0-9]{3}$/;

/** "<7 or more digits>" -> "••• ••• 123" (maskPhone's format without a country code); null for fewer digits. */
export function maskNumber(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  return digits.length >= 7 ? `${BULLETS} ${BULLETS} ${digits.slice(-3)}` : null;
}

/** Who wrote a relayed message, for a session: a name, or a masked number, never a WhatsApp id. */
export function senderLabel(dir: SendDirectory, m: Pick<WaMessage, 'sender' | 'fromMe'>): string {
  const name = senderName(dir, m.sender, m.fromMe);
  // An excluded person is never hinted at, not even by a masked number (relay refuses them anyway).
  if (name !== UNKNOWN_SENDER || !m.sender || isExcludedSender(dir, m.sender)) return name;
  // Only the first @ of a line may start the match: same result as /@.*$/, read once.
  return maskNumber(m.sender.replace(/@(?<!@.*?@).*$/, '')) ?? UNKNOWN_SENDER;
}

/** A stored sender as a session may see it: a fit name, a masked number, or Unknown sender. */
export function senderShown(v: unknown): string {
  if (typeof v === 'string' && MASKED_NUMBER.test(v)) return v;
  return safeName(v) ?? UNKNOWN_SENDER;
}
