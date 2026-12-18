// Shadow mode's stamp (docs/phase-3.md §4): every action, question, approval, reminder, pending item and tools' event
// made in shadow carries `shadow: true`; in any other mode such work is never released, run, matched or sent.
import type { OpenWaMode } from '../openwa/types.ts';

/** The stamp for new work: `{ shadow: true }` in shadow mode, else nothing. Throws on anything but a mode, so a deps site without one fails. */
export function shadowStamp(mode: OpenWaMode): { shadow?: true } {
  if (mode !== 'fake' && mode !== 'shadow' && mode !== 'live') throw new TypeError('shadowStamp: the OpenWA mode is missing');
  return mode === 'shadow' ? { shadow: true } : {};
}

/** True when a stored doc was made in shadow and the mode now is another. */
export const shadowBarred = (mode: OpenWaMode | undefined, doc: object | null | undefined): boolean => mode !== 'shadow' && (doc as { shadow?: unknown } | null | undefined)?.shadow === true;

/** A query filter that leaves out work made in shadow, outside shadow mode; in shadow, none. */
export const notShadowWork = (mode: OpenWaMode | undefined): { shadow?: { $ne: true } } => (mode === 'shadow' ? {} : { shadow: { $ne: true } });
