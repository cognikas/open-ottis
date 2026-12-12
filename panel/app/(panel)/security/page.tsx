import Link from 'next/link';
import { AUDIT_TYPES, recentAudit } from '../../../lib/server/audit.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import type { AuditType } from '../../../lib/server/audit.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { Badge, Empty, Mono, PageHeader, Table, Td } from '../../../components/ui.tsx';

function isAuditType(v: unknown): v is AuditType {
  return typeof v === 'string' && (AUDIT_TYPES as readonly string[]).includes(v);
}

function metaText(meta: Record<string, unknown> | null): string {
  if (!meta) return '';
  return Object.entries(meta)
    .map(([k, v]) => `${k}=${typeof v === 'object' && v !== null ? JSON.stringify(v) : String(v)}`)
    .join(' ')
    .slice(0, 300);
}

export default async function SecurityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requirePage('security:view');
  const tz = await panelTimeZone();
  const sp = await searchParams;
  const type = isAuditType(sp.type) ? sp.type : undefined;
  const events = await recentAudit(await liveDb(), { limit: 300, type });
  return (
    <>
      <PageHeader title="Security events">
        The audit log (kept 180 days): sign-ins, TOTP, user and role changes, sessions, tokens, number reveals, denied access and policy load failures. It never holds passwords, tokens, codes or numbers.
      </PageHeader>
      <div className="mb-6 flex flex-wrap gap-2">
        <Link href="/security" className={`rounded-full border px-3 py-1 text-xs ${type ? 'border-slate-300 dark:border-slate-700' : 'border-sky-500 bg-sky-50 dark:bg-sky-500/15'}`}>
          all
        </Link>
        {AUDIT_TYPES.map((t) => (
          <Link key={t} href={`/security?type=${t}`} className={`rounded-full border px-3 py-1 text-xs ${t === type ? 'border-sky-500 bg-sky-50 dark:bg-sky-500/15' : 'border-slate-300 dark:border-slate-700'}`}>
            {t}
          </Link>
        ))}
      </div>
      {events.length === 0 ? (
        <Empty>No events.</Empty>
      ) : (
        <Table head={['When', 'Event', 'Outcome', 'Actor', 'Target', 'From', 'Details']}>
          {events.map((e) => (
            <tr key={e.id}>
              <Td className="whitespace-nowrap text-xs">{fmtTime(e.at, tz)}</Td>
              <Td>
                <Mono>{e.type}</Mono>
              </Td>
              <Td>
                <Badge tone={e.outcome === 'ok' ? 'green' : e.outcome === 'denied' ? 'red' : 'amber'}>{e.outcome}</Badge>
              </Td>
              <Td className="text-xs">
                {e.actor?.userId ? <Mono>{e.actor.userId}</Mono> : '—'}
                {e.actor?.role ? <span className="ml-1 text-slate-500">{e.actor.role}</span> : null}
                {e.actor?.tokenId ? (
                  <p>
                    token <Mono>{e.actor.tokenId}</Mono>
                  </p>
                ) : null}
              </Td>
              <Td className="text-xs">{e.target ? `${e.target.kind} ${e.target.id}` : '—'}</Td>
              <Td className="text-xs">{e.ip ?? '—'}</Td>
              <Td className="max-w-sm break-words text-xs text-slate-600 dark:text-slate-400">{metaText(e.meta)}</Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
