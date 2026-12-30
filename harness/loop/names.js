// The names the loop's system prompt lists (docs/phase-3.md §6), from the read-only view loop_names (migration 0009),
// which leaves out excluded people and Carlos and holds names only. Read at start and again on a timer; a failed read
// keeps the last good list (none before the first). Logs hold counts and an error's name only, never a name.

/** How often the names are read again. */
export const NAMES_REFRESH_MS = 5 * 60_000;
/** At most this many names are read, in name order. */
export const MAX_NAMES = 500;

// an error's name, logged only as a plain word
const nameOf = (err) => (typeof err?.name === 'string' && /^[A-Za-z_-]{1,40}$/.test(err.name) ? err.name : 'other');

/**
 * @param deps {{collection: {find: Function}, log?: (entry: object) => void}}  collection: the view loop_names
 * @returns {{refresh: () => Promise<string[]>, current: () => string[]}}
 */
export function createNames({ collection, log = () => {} }) {
  let names = null;
  let failures = 0;
  let reading = null;
  const say = (entry) => {
    try { log(entry); } catch { /* a broken log never stops the reads */ }
  };

  /** Reads the names again (a read already out is shared); never throws. */
  function refresh() {
    reading ??= read().finally(() => {
      reading = null;
    });
    return reading;
  }

  async function read() {
    try {
      const rows = await collection.find({}, { projection: { _id: 0, name: 1 } }).sort({ name: 1 }).limit(MAX_NAMES).toArray();
      const next = rows.map((r) => r?.name).filter((n) => typeof n === 'string');
      if (failures || names === null || next.length !== names.length) say({ type: 'names-loaded', count: next.length });
      names = next;
      failures = 0;
    } catch (err) {
      failures += 1;
      if (failures === 1) say({ type: names === null ? 'names-load-failed' : 'names-reload-failed', name: nameOf(err) });
    }
    return names ?? [];
  }

  return { refresh, current: () => names ?? [] };
}
