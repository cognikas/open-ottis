import Link from 'next/link';
import { liveDb } from '../../../lib/server/db.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { grantsView, loadSnapshot } from '../../../lib/server/policy.ts';
import type { GrantStatus, GrantView } from '../../../lib/server/policy.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { Badge, Empty, Mono, PageHeader, StatusBadge } from '../../../components/ui.tsx';

const FILTERS: (GrantStatus | 'all')[] = ['all', 'active', 'permanent', 'pending', 'expired', 'revoked', 'superseded'];

function isFilter(v: unknown): v is GrantStatus | 'all' {
  return typeof v === 'string' && (FILTERS as string[]).includes(v);
}

function sortKey(g: GrantView): string {
  return g.validFrom ?? g.createdAt ?? '';
}

export default async function GrantsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePage('policy:read');
  const tz = await panelTimeZone();
  const sp = await searchParams;
  const filter = isFilter(sp.status) ? sp.status : 'all';
  const all = grantsView(await loadSnapshot(await liveDb()));
  const grants = all.filter((g) => filter === 'all' || g.status === filter).sort((a, b) => (sortKey(a) < sortKey(b) ? 1 : -1));
  const count = (s: GrantStatus | 'all') => (s === 'all' ? all.length : all.filter((g) => g.status === s).length);
  return (
    <>
      <PageHeader title="Grants">Every grant, newest first: what it allows, to whom, and for how long.</PageHeader>
      <div className="mb-6 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Link
            key={f}
            href={f === 'all' ? '/grants' : `/grants?status=${f}`}
            className={`rounded-full border px-3 py-1 text-sm ${
              f === filter
                ? 'border-sky-500 bg-sky-50 text-sky-900 dark:bg-sky-500/15 dark:text-sky-200'
                : 'border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            {f} <span className="tabular-nums text-slate-400">{count(f)}</span>
          </Link>
        ))}
      </div>
      {grants.length === 0 ? (
        <Empty>No grants match.</Empty>
      ) : (
        <ol className="relative ml-3 border-l border-slate-300 dark:border-slate-700">
          {grants.map((g) => (
            <li key={g.id} className="mb-6 ml-6">
              <span
                className={`absolute -left-[7px] mt-1.5 h-3.5 w-3.5 rounded-full border-2 border-white dark:border-slate-950 ${
                  g.status === 'active' || g.status === 'permanent' ? 'bg-emerald-500' : g.status === 'pending' ? 'bg-amber-500' : g.status === 'revoked' ? 'bg-rose-500' : 'bg-slate-400'
                }`}
              />
              <div className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusBadge status={g.status} />
                  <Badge tone="blue">{g.kind}</Badge>
                  <Mono>{g.id}</Mono>
                </div>
                <p className="mt-2 text-sm">{g.scope}</p>
                <dl className="mt-3 grid gap-x-6 gap-y-1 text-xs text-slate-600 sm:grid-cols-2 dark:text-slate-400">
                  <div>
                    <dt className="inline font-medium">From </dt>
                    <dd className="inline">{fmtTime(g.validFrom, tz)}</dd>
                  </div>
                  <div>
                    <dt className="inline font-medium">Until </dt>
                    <dd className="inline">{g.validUntil ? fmtTime(g.validUntil, tz) : 'permanent'}</dd>
                  </div>
                  {g.revokedAt ? (
                    <div>
                      <dt className="inline font-medium">Revoked </dt>
                      <dd className="inline">{fmtTime(g.revokedAt, tz)}</dd>
                    </div>
                  ) : null}
                  <div>
                    <dt className="inline font-medium">Given by </dt>
                    <dd className="inline">
                      {g.by.personId ?? 'unknown'}
                      {g.by.channel ? ` via ${g.by.channel}` : ''}
                      {g.by.at ? `, ${fmtTime(g.by.at, tz)}` : ''}
                    </dd>
                  </div>
                  {g.supersedes ? (
                    <div>
                      <dt className="inline font-medium">Supersedes </dt>
                      <dd className="inline">{g.supersedes}</dd>
                    </div>
                  ) : null}
                </dl>
                <div className="mt-3 flex flex-wrap gap-1">
                  {[...g.appliesTo.chatIds, ...g.appliesTo.sessionIds, ...g.appliesTo.personIds].map((id) => (
                    <Badge key={`${g.id}-${id}`}>{id}</Badge>
                  ))}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}
