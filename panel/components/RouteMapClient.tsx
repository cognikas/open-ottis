'use client';

// React Flow renders in the browser only (its inline styles come from script, allowed by the CSP).
import dynamic from 'next/dynamic';
import type { RouteMap } from '../lib/server/policy.ts';

const RouteMapFlow = dynamic(() => import('./RouteMapFlow.tsx'), {
  ssr: false,
  loading: () => <p className="p-6 text-sm text-slate-500">Loading the map…</p>,
});

export function RouteMapClient({ map }: { map: RouteMap }) {
  return <RouteMapFlow map={map} />;
}
