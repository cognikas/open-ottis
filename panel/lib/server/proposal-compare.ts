// What an approver must not miss behind masking (docs/phase-2.md §3): numbers with the same last
// digits mask alike, so the comparison runs on the server on the full values. Pure.
import { maskDeep } from './mask.ts';

export type Mark = 'kept' | 'added' | 'removed';
export interface MarkedItem {
  /** The item as it is shown: masked. */
  value: unknown;
  mark: Mark;
}

export interface FieldComparison {
  /** A list of plain values (numbers, WhatsApp ids, words): each item kept, added or removed, compared on the full values. */
  items: MarkedItem[] | null;
  /** Paths inside the field whose values differ while their masked forms are the same: shown as "differs (masked)". */
  maskedDiffers: string[];
}

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
const isPrimitive = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A value masked as it would be under this key in its document (phones, WhatsApp ids, ids, free text). */
export function maskUnder(key: string, value: unknown): unknown {
  if (value === undefined) return undefined;
  return (maskDeep({ [key]: value }) as Record<string, unknown>)[key];
}

function markItems(field: string, before: unknown[], after: unknown[]): MarkedItem[] {
  // Masked as an item of the field (so "waIds" items are masked as WhatsApp ids).
  const shown = (v: unknown) => (maskUnder(field, [v]) as unknown[])[0];
  const out: MarkedItem[] = before.map((v) => ({ value: shown(v), mark: after.some((x) => same(x, v)) ? 'kept' : 'removed' }));
  for (const v of after) if (!before.some((x) => same(x, v))) out.push({ value: shown(v), mark: 'added' });
  return out;
}

function walk(key: string, path: string, a: unknown, b: unknown, out: string[]): void {
  if (out.length >= 50) return;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a !== b && maskUnder(key, a) === maskUnder(key, b)) out.push(path);
    return;
  }
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.max(a.length, b.length); i += 1) walk(key, `${path}[${i}]`, a[i], b[i], out);
    return;
  }
  if (isPlain(a) && isPlain(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) walk(k, `${path}.${k}`, a[k], b[k], out);
  }
}

/**
 * One field of an update, compared on the full values: list items marked kept, added or
 * removed; changed strings with an unchanged mask listed. A create has no markers.
 */
export function compareField(field: string, before: unknown, after: unknown): FieldComparison {
  if (before === undefined || after === undefined) return { items: null, maskedDiffers: [] };
  const lists = Array.isArray(before) && Array.isArray(after) && [...before, ...after].every(isPrimitive);
  const maskedDiffers: string[] = [];
  walk(field, field, before, after, maskedDiffers);
  return { items: lists ? markItems(field, before as unknown[], after as unknown[]) : null, maskedDiffers };
}

// ---- the change, field by field, as the detail page shows it -------------------------------------

/** One row of the change table: masked values, with the markers computed on the full ones. */
export interface ChangeRowData {
  field: string;
  /** The value the change replaces: the live one while open, the recorded one once decided. */
  now: unknown;
  /** False for a decided proposal made before `before` was recorded: its old value is unknown, not absent. */
  nowRecorded: boolean;
  proposed: unknown;
  removed: boolean;
  widening: boolean;
  items: MarkedItem[] | null;
  maskedDiffers: string[];
  prompt: boolean;
}

export const HIDDEN_VALUE = '(hidden: excluded person)';
export const NOT_SHOWN_VALUE = '(not shown)';

type ChangeLike = { doc: Record<string, unknown> } | { set?: Record<string, unknown>; unset?: string[] };

/**
 * What a change is compared with: the live document while open; the values recorded at creation
 * once decided ("not recorded", never "absent").
 */
export function baselineOf(
  p: { op: 'create' | 'update'; before?: Record<string, unknown> },
  open: boolean,
  current: Record<string, unknown> | null,
): { values: Record<string, unknown> | null; column: 'Now' | 'Before'; recorded: boolean } {
  if (open) return { values: current, column: 'Now', recorded: true };
  if (p.op === 'create') return { values: null, column: 'Before', recorded: true };
  return p.before ? { values: p.before, column: 'Before', recorded: true } : { values: null, column: 'Before', recorded: false };
}

/**
 * The rows of a change against the current document. `hide`: an excluded person's document for
 * a non-superadmin; `neverShown`: fields no page shows. Markers only for an update.
 */
export function changeRows(
  p: { op: 'create' | 'update'; change: ChangeLike },
  current: Record<string, unknown> | null,
  opts: { widening: string[]; prompt: string[]; hide: boolean; neverShown: (field: string) => boolean; recorded?: boolean },
): ChangeRowData[] {
  const recorded = opts.recorded !== false;
  const show = (field: string, v: unknown) => {
    if (opts.neverShown(field)) return NOT_SHOWN_VALUE;
    if (v === undefined) return undefined;
    if (opts.hide && typeof v !== 'boolean') return HIDDEN_VALUE;
    return maskUnder(field, v);
  };
  const widens = (field: string) => opts.widening.includes('new') || opts.widening.some((w) => w === field || w.startsWith(`${field}.`));
  const compared = (field: string, before: unknown, after: unknown) =>
    opts.hide || opts.neverShown(field) || !recorded ? { items: null, maskedDiffers: [] } : compareField(field, before, after);
  const row = (field: string, now: unknown, proposed: unknown, removed: boolean, cmp: FieldComparison): ChangeRowData => ({
    field,
    now: recorded ? show(field, now) : undefined,
    nowRecorded: recorded,
    proposed: show(field, proposed),
    removed,
    widening: widens(field),
    items: cmp.items,
    maskedDiffers: cmp.maskedDiffers,
    prompt: opts.prompt.includes(field),
  });
  if ('doc' in p.change) {
    return Object.entries(p.change.doc)
      .filter(([k]) => k !== '_id')
      .map(([k, v]) => row(k, undefined, v, false, { items: null, maskedDiffers: [] }));
  }
  const set = p.change.set ?? {};
  return [
    ...Object.entries(set).map(([k, v]) => row(k, current?.[k], v, false, compared(k, current?.[k], v))),
    ...(p.change.unset ?? []).map((k) => row(k, current?.[k], undefined, true, { items: null, maskedDiffers: [] })),
  ];
}
