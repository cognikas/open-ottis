import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { loadSnapshot, rulesView } from '../../../lib/server/policy.ts';
import { Badge, Card, LockedBadge, Mono, PageHeader, VerdictBadge } from '../../../components/ui.tsx';

const ORDER = ['wake', 'deliver', 'relay', 'send', 'change-config', 'wa-admin'];

export default async function RulesPage() {
  await requirePage('policy:read');
  const byAction = rulesView(await loadSnapshot(await liveDb()));
  const actions = [...ORDER.filter((a) => a in byAction), ...Object.keys(byAction).filter((a) => !ORDER.includes(a))];
  return (
    <>
      <PageHeader title="Rules">
        Grouped by action, in the order the engine tries them (highest priority first; the first rule whose conditions all hold decides). Locked rules are the floor only Carlos in session may change.
      </PageHeader>
      <div className="space-y-8">
        {actions.map((action) => (
          <section key={action}>
            <h2 className="mb-3 text-lg font-semibold">
              <Mono>{action}</Mono>
            </h2>
            <div className="space-y-3">
              {(byAction[action] ?? []).map((r) => (
                <Card key={r.id} className={r.enabled ? '' : 'opacity-60'}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs tabular-nums dark:bg-slate-800">{r.priority}</span>
                    <VerdictBadge verdict={r.effect} />
                    {r.locked ? <LockedBadge /> : null}
                    {r.enabled ? null : <Badge>disabled</Badge>}
                    {r.source ? <Badge tone="blue">from {r.source}</Badge> : null}
                    <Mono>{r.id}</Mono>
                  </div>
                  {r.description ? <p className="mt-2 text-sm">{r.description}</p> : null}
                  <div className="mt-3 text-sm">
                    <p className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">When</p>
                    <ul className="mt-1 list-disc space-y-0.5 pl-5">
                      {r.when.map((line, i) => (
                        <li key={`${r.id}-w${i}`}>{line}</li>
                      ))}
                    </ul>
                  </div>
                  <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">
                    <span className="text-xs font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Reason </span>
                    {r.reason}
                  </p>
                  {r.obligations.length > 0 ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {r.obligations.map((o, i) => (
                        <Badge key={`${r.id}-o${i}`} tone="amber">
                          {o}
                        </Badge>
                      ))}
                    </div>
                  ) : null}
                </Card>
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}
