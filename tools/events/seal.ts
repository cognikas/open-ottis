// The events' seal (docs/phase-2b.md §13): two HMACs only the tools can make, so nothing an inserter wrote decides what an event is.
// seal.insert covers _id, kind, source, dedupeKey, at, raw; seal.intake adds chatId, actor, addressed, view. links, counters, seen, status, lease and outcome are not sealed.
// Key: HMAC-SHA-256(audit key, 'ottis-events-seal-v1'); a value the encoding does not know cannot be sealed, so never passes for sealed.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { MIN_HASH_KEY_LENGTH } from '../audit.ts';
import type { EventDoc } from './model.ts';

export const SEAL_CONTEXT = 'ottis-events-seal-v1';
export const INSERT_FIELDS = Object.freeze(['_id', 'kind', 'source', 'dedupeKey', 'at', 'raw'] as const);
export const INTAKE_FIELDS = Object.freeze([...INSERT_FIELDS, 'chatId', 'actor', 'addressed', 'view'] as const);
type SealFields = typeof INSERT_FIELDS | typeof INTAKE_FIELDS;

/** Returns the seal key; throws when the audit key cannot be read (nothing is taken in or served then). */
export type SealKey = () => Buffer;

/** The seal key from the audit key. Throws on a missing or short audit key. */
export function deriveSealKey(auditKey: string): Buffer {
  if (typeof auditKey !== 'string' || auditKey.length < MIN_HASH_KEY_LENGTH) throw new TypeError('deriveSealKey: the audit key is missing or short');
  return createHmac('sha256', auditKey).update(SEAL_CONTEXT, 'utf8').digest();
}

/** A seal key read from the audit key on each use (it is read again for each call, as the audit's). */
export const sealKeyFrom =
  (hashKey: () => string): SealKey =>
  () =>
    deriveSealKey(hashKey());

/** One encoding for a value as written and as read back: keys sorted, dates and object ids tagged, undefined as null; tag-shaped keys cannot occur in a sealed object. */
function canonical(v: unknown): string {
  if (v === undefined || v === null) return 'null';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new TypeError('seal: an invalid date');
    return `{"$date":${JSON.stringify(v.toISOString())}}`;
  }
  if (v instanceof ObjectId) return `{"$oid":${JSON.stringify(v.toHexString())}}`;
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (typeof v === 'object') {
    // Plain objects only: a Long, a Binary, a Decimal128 or any other class is refused, not guessed.
    const proto: unknown = Object.getPrototypeOf(v);
    if (proto !== Object.prototype && proto !== null) throw new TypeError('seal: a value of an unknown class cannot be sealed');
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.some((k) => k.startsWith('$'))) throw new TypeError('seal: a key starting with a dollar sign cannot be sealed');
    return `{${keys
      .sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
      .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
      .join(',')}}`;
  }
  if (typeof v === 'number' && !Number.isFinite(v)) throw new TypeError('seal: not a finite number');
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return JSON.stringify(v);
  throw new TypeError(`seal: a ${typeof v} cannot be sealed`);
}

function sealOver(key: Buffer, doc: Partial<EventDoc>, fields: SealFields): string {
  const d = doc as Record<string, unknown>;
  const body = `${SEAL_CONTEXT}\n${fields.map((f) => `${f}=${canonical(d[f])}`).join('\n')}`;
  return createHmac('sha256', key).update(body, 'utf8').digest('hex');
}

/** seal.insert for an event the tools insert. Throws on a value that cannot be sealed. */
export const insertSeal = (key: Buffer, doc: Partial<EventDoc>): string => sealOver(key, doc, INSERT_FIELDS);
/** seal.intake for an event as intake leaves it. Throws on a value that cannot be sealed. */
export const intakeSeal = (key: Buffer, doc: Partial<EventDoc>): string => sealOver(key, doc, INTAKE_FIELDS);

function matches(key: Buffer, doc: Partial<EventDoc>, fields: SealFields, seal: unknown): boolean {
  if (typeof seal !== 'string' || !/^[0-9a-f]{64}$/.test(seal)) return false;
  let expected: string;
  try {
    expected = sealOver(key, doc, fields);
  } catch {
    return false; // a value that cannot be encoded was not sealed by us
  }
  return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(seal, 'hex'));
}

/** True when the event carries a valid seal.insert (the tools inserted it). */
export const hasInsertSeal = (key: Buffer, doc: Partial<EventDoc>): boolean => matches(key, doc, INSERT_FIELDS, doc.seal?.insert);
/** True when the event carries a valid seal.intake (intake computed everything it holds). */
export const hasIntakeSeal = (key: Buffer, doc: Partial<EventDoc>): boolean => matches(key, doc, INTAKE_FIELDS, doc.seal?.intake);

/** The event as the tools insert it: the same document with its seal.insert (insert.ts inserts it). */
export function sealedForInsert<T extends Omit<EventDoc, 'seal'>>(key: Buffer, doc: T): T & { seal: { insert: string } } {
  return { ...doc, seal: { insert: insertSeal(key, doc) } };
}

/** Intake's first gate: an unsealed WhatsApp message from the listener or injector, or any event with a valid seal.insert. */
export function acceptedInsert(key: Buffer, doc: EventDoc): boolean {
  const d = doc as unknown as Record<string, unknown>;
  if (!('seal' in d)) return doc.kind === 'wa-message' && (doc.source === 'listener' || doc.source === 'injector');
  return hasInsertSeal(key, doc);
}

const projection = (fields: readonly string[]): Readonly<Record<string, 1>> => Object.freeze(Object.fromEntries(fields.map((f) => [f, 1 as const])));

/** Reads every field seal.insert covers, and the seal. */
export const INSERT_PROJECTION = projection([...INSERT_FIELDS, 'seal']);
/** Reads every field seal.intake covers, and the seal. */
export const SEALED_PROJECTION = projection([...INTAKE_FIELDS, 'seal']);
/** What the event step reads and hands to handlers: the sealed fields plus the tools' own changing fields; nothing else an inserter added. */
export const KNOWN_FIELDS = Object.freeze([...INTAKE_FIELDS, 'links', 'seen', 'counters', 'status', 'lease'] as const);
export const KNOWN_PROJECTION = projection([...KNOWN_FIELDS, 'seal']);
