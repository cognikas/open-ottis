'use client';
// The panel's time zone for client components: the layout reads it on the server and provides it.
import { createContext, useContext } from 'react';
import type { ReactNode } from 'react';
import { FALLBACK_TIME_ZONE } from '../lib/ui/format.ts';

const Zone = createContext<string>(FALLBACK_TIME_ZONE);

export function TimeZoneProvider({ zone, children }: { zone: string; children: ReactNode }) {
  return <Zone.Provider value={zone}>{children}</Zone.Provider>;
}

export function useTimeZone(): string {
  return useContext(Zone);
}
