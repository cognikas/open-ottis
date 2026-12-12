// What the model may be shown of people and their text (docs/phase-2b.md §13): names and our ids only, never a phone number
// or a WhatsApp id; excluded people are filtered before the model. Pure: the directory in, nothing read or written.
import type { Directory } from './events/model.ts';

export const UNKNOWN_SENDER = 'Unknown sender';
export const UNKNOWN_CHAT = 'Unknown chat';
const MAX_NAME = 80;
/** Control, format (direction, tags), private-use and lone surrogate characters: never in a name. */
const HIDDEN_IN_NAME = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
/** Format characters (direction, tags, invisible ones) but the zero-width joiner, and lone surrogates: never in a text shown. */
const HIDDEN_IN_TEXT = /(?!\u200d)\p{Cf}|\p{Cs}/gu;
/** A name shaped like an id: something@something. */
const ID_SHAPED = /\S@\S/;

/** True when a text is or holds a phone number: five numeric characters in a row, or seven anywhere, in any script. */
export function holdsPhone(s: string): boolean {
  return /\p{N}{5}/u.test(s) || (s.match(/\p{N}/gu)?.length ?? 0) >= 7;
}

/** A name fit to show the model: no hidden characters, at most 80 characters, never id-shaped or a phone number; else null. */
export function safeName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(HIDDEN_IN_NAME, '').replace(/\s+/g, ' ').trim();
  if (!s || ID_SHAPED.test(s) || holdsPhone(s)) return null;
  return cutPoints(s, MAX_NAME);
}

/** At most `max` code points (a surrogate pair is never split), without lone surrogates. */
export function cutPoints(s: string, max: number): string {
  const clean = s.replace(/\p{Cs}/gu, '');
  if (clean.length <= max) return clean;
  return Array.from(clean).slice(0, max).join('');
}

/** A text from a chat without its format characters (bidi, tags, invisible ones); joiners stay, so emoji keep their shape. */
export const stripFormat = (s: string): string => s.replace(HIDDEN_IN_TEXT, '');

/** True when this WhatsApp person is an excluded person of the directory (an exact WhatsApp id match). */
export const isExcludedSender = (dir: Directory, waId: string | null): boolean => waId !== null && dir.personByWaId(waId)?.excluded === true;

const isOttis = (dir: Directory, waId: string | null): boolean => waId !== null && (dir.settings?.ottis?.waIds ?? []).includes(waId);

/** Whose message or quote is hidden from the model: an excluded person's, or one with a missing or unreadable author. */
export const hiddenAuthor = (dir: Directory, waId: string | null, fromMe: boolean | null): boolean =>
  fromMe !== true && !isOttis(dir, waId) && (waId === null || isExcludedSender(dir, waId));

/** Who wrote a message, as the model is told: "Ottis", the owner's name for their numbers, a directory name, else "Unknown sender". An excluded person is never named. */
export function senderName(dir: Directory, waId: string | null, fromMe: boolean | null): string {
  if (fromMe === true || isOttis(dir, waId)) return 'Ottis';
  if (waId === null) return UNKNOWN_SENDER;
  if ((dir.carlos?.waIds ?? []).includes(waId)) return 'Carlos';
  const person = dir.personByWaId(waId);
  return person?.excluded === true ? UNKNOWN_SENDER : (safeName(person?.name) ?? UNKNOWN_SENDER);
}

/** A mention as WhatsApp writes it in a text: "@" and the person's number. */
const MENTION = /@([0-9]{5,24})(?![0-9])/g;

/** Each "@<number>" mention in a text as "@<name>", else "@someone": a WhatsApp number never reaches the model. */
export function maskMentions(dir: Directory, text: string): string {
  return text.replace(MENTION, (_, digits: string) => {
    const forms = [`${digits}@lid`, `${digits}@c.us`];
    if (forms.some((w) => isExcludedSender(dir, w))) return '@someone';
    const name = forms.map((w) => senderName(dir, w, null)).find((n) => n !== UNKNOWN_SENDER);
    return `@${name ?? 'someone'}`;
  });
}
