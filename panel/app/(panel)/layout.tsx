import type { ReactNode } from 'react';
import { roleHas, SESSION_TTL_MS } from '../../lib/server/access.ts';
import type { Permission } from '../../lib/server/access.ts';
import { viewerIsCarlos } from '../../lib/server/carlos-guard.ts';
import { requirePage } from '../../lib/server/guard.ts';
import { panelTimeZone } from '../../lib/server/time-zone.ts';
import { fmtTime } from '../../lib/ui/format.ts';
import { TimeZoneProvider } from '../../components/TimeZone.tsx';
import { NavLinks, SignOutButtons } from '../../components/Shell.tsx';
import type { NavItem } from '../../components/Shell.tsx';
import { StepUpProvider } from '../../components/StepUp.tsx';
import { Badge } from '../../components/ui.tsx';

// Each page checks its own permission too: this layout only decides what the sidebar shows.
const NAV: (NavItem & { permission: Permission })[] = [
  { href: '/', label: 'Overview', permission: 'policy:read' },
  { href: '/chats', label: 'Chats', permission: 'policy:read' },
  { href: '/routes', label: 'Route map', permission: 'policy:read' },
  { href: '/rules', label: 'Rules', permission: 'policy:read' },
  { href: '/grants', label: 'Grants', permission: 'policy:read' },
  { href: '/people', label: 'People and sessions', permission: 'policy:read' },
  { href: '/engine', label: 'Ask the engine', permission: 'engine:ask' },
  { href: '/proposals', label: 'Proposals', permission: 'policy:read' },
  { href: '/alerts', label: 'Alerts', permission: 'alerts:view' },
  { href: '/security', label: 'Security events', permission: 'security:view' },
  { href: '/tokens', label: 'Tokens', permission: 'tokens:own' },
  { href: '/users', label: 'Users', permission: 'users:manage' },
  { href: '/stop-switch', label: 'Stop switch', permission: 'tokens:kill-switch' },
];
// The owner's own pages (docs/phase-2b.md §7), first in the sidebar.
const CARLOS_NAV: NavItem[] = [
  { href: '/talk', label: 'Talk to Ottis' },
  { href: '/approvals', label: 'Approvals' },
];

export default async function PanelLayout({ children }: { children: ReactNode }) {
  const viewer = await requirePage(null);
  const carlos = viewer.role === 'superadmin' && (await viewerIsCarlos(viewer).catch(() => false));
  const items = [...(carlos ? CARLOS_NAV : []), ...NAV.filter((n) => roleHas(viewer.role, n.permission)).map(({ href, label }) => ({ href, label }))];
  const tz = await panelTimeZone();
  const ends = Math.min(viewer.sessionExpiresAt.getTime(), viewer.sessionCreatedAt.getTime() + SESSION_TTL_MS[viewer.role]);
  return (
    <TimeZoneProvider zone={tz}>
    <StepUpProvider>
      <div className="flex min-h-screen">
        <aside className="hidden w-60 shrink-0 flex-col justify-between border-r border-slate-200 bg-white p-4 md:flex dark:border-slate-800 dark:bg-slate-900">
          <div>
            <div className="mb-6 px-3">
              <p className="text-base font-semibold tracking-tight">Ottis manager</p>
              <p className="text-xs text-slate-500 dark:text-slate-400">read-only policy view</p>
            </div>
            <NavLinks items={items} />
          </div>
          <div className="border-t border-slate-200 pt-4 dark:border-slate-800">
            <div className="mb-3 px-3">
              <p className="truncate text-sm font-medium">{viewer.name}</p>
              <p className="mt-1 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
                <Badge tone={viewer.role === 'superadmin' ? 'violet' : 'blue'}>{viewer.role}</Badge>
              </p>
              <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Session ends {fmtTime(new Date(ends), tz)}</p>
            </div>
            <SignOutButtons canRevokeOwn={roleHas(viewer.role, 'sessions:revoke-own')} />
          </div>
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex items-center justify-between border-b border-slate-200 bg-white px-4 py-3 md:hidden dark:border-slate-800 dark:bg-slate-900">
            <p className="font-semibold">Ottis manager</p>
            <Badge tone={viewer.role === 'superadmin' ? 'violet' : 'blue'}>{viewer.role}</Badge>
          </header>
          <div className="border-b border-slate-200 bg-white p-2 md:hidden dark:border-slate-800 dark:bg-slate-900">
            <NavLinks items={items} />
            <SignOutButtons canRevokeOwn={roleHas(viewer.role, 'sessions:revoke-own')} />
          </div>
          <main className="mx-auto w-full max-w-7xl flex-1 p-6 lg:p-8">{children}</main>
        </div>
      </div>
    </StepUpProvider>
    </TimeZoneProvider>
  );
}
