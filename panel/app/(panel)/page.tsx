import { liveDb } from '../../lib/server/db.ts';
import { panelTimeZone } from '../../lib/server/time-zone.ts';
import { requirePage } from '../../lib/server/guard.ts';
import { loadSnapshot, overview } from '../../lib/server/policy.ts';
import { fmtTime } from '../../lib/ui/format.ts';
import { Badge, Card, Mono, PageHeader } from '../../components/ui.tsx';

export default async function OverviewPage() {
  await requirePage('policy:read');
  const tz = await panelTimeZone();
  const db = await liveDb();
  const snap = await loadSnapshot(db);
  const o = await overview(db, snap);
  const lockedOk = o.lockedRules.present === o.lockedRules.total;
  return (
    <>
      <PageHeader title="Overview">What the policy database holds right now, read as the engine reads it.</PageHeader>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Card title="Database">
          <p className="text-2xl font-semibold">
            <Badge tone="green">answers</Badge>
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">MongoDB ping ok</p>
        </Card>
        <Card title="Search (mongot)">
          <p className="text-2xl font-semibold">{o.mongot.ok ? <Badge tone="green">answers</Badge> : <Badge tone="red">no answer</Badge>}</p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{o.mongot.ok ? `${o.mongot.searchIndexes ?? 0} search index(es) on chats` : 'search index listing failed'}</p>
        </Card>
        <Card title="Ruleset">
          <p className="text-lg font-semibold">
            <Mono>{o.rulesetVersion}</Mono>
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">{o.enabledRules} enabled rules</p>
        </Card>
        <Card title="Locked rules">
          <p className="text-2xl font-semibold">
            {o.lockedRules.present}/{o.lockedRules.total} {lockedOk ? <Badge tone="green">in place</Badge> : <Badge tone="red">missing</Badge>}
          </p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">The floor only Carlos in session may change</p>
        </Card>
      </div>
      <div className="mt-6 grid gap-4 lg:grid-cols-3">
        <Card title="Documents" className="lg:col-span-2">
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            {Object.entries(o.counts).map(([name, count]) => (
              <div key={name}>
                <dt className="text-xs uppercase tracking-wide text-slate-500 dark:text-slate-400">{name}</dt>
                <dd className="text-xl font-semibold tabular-nums">{count}</dd>
              </div>
            ))}
          </dl>
        </Card>
        <Card title="Last policy load">
          <p className="text-lg font-semibold">{fmtTime(o.lastLoad, tz)}</p>
          <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Loaded and validated for this page; a load that fails shows &ldquo;unavailable&rdquo; instead.</p>
        </Card>
      </div>
    </>
  );
}
