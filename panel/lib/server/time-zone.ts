// The panel's time zone: settings.timezone when it is a real IANA zone, else UTC.
import { cache } from 'react';
import type { Db } from 'mongodb';
import { DbUnavailable } from './db.ts';
import { FALLBACK_TIME_ZONE, isTimeZone } from '../ui/format.ts';

/** The zone of a settings document (or null). */
export function zoneOf(settings: { timezone?: unknown } | null | undefined): string {
  const tz = settings?.timezone;
  return isTimeZone(tz) ? tz : FALLBACK_TIME_ZONE;
}

/** The zone stored in the database; DbUnavailable when the read fails (a day counted in the wrong zone is worse than no answer). */
export async function readTimeZone(db: Db): Promise<string> {
  try {
    return zoneOf(await db.collection<{ _id: string; timezone?: unknown }>('settings').findOne({ _id: 'settings:main' }, { projection: { timezone: 1 } }));
  } catch {
    throw new DbUnavailable();
  }
}

let warned = false;

/** The zone for display: UTC when it cannot be read (the page still shows). */
export const panelTimeZone = cache(async (db?: Db): Promise<string> => {
  try {
    return await readTimeZone(db ?? (await (await import('./db.ts')).liveDb()));
  } catch {
    if (!warned) {
      warned = true;
      console.warn('panel: the time zone could not be read; showing UTC');
    }
    return FALLBACK_TIME_ZONE;
  }
});
