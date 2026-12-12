import Link from 'next/link';
import { roleHas } from '../../../lib/server/access.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { listProposals, PROPOSAL_STATUSES, proposalView } from '../../../lib/server/proposals.ts';
import type { ProposalStatus as Status } from '../../../lib/server/proposals.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { ProposalStatus, WideningFlags } from '../../../components/ProposalView.tsx';
import { Badge, Empty, Mono, PageHeader, Table, Td, buttonClass } from '../../../components/ui.tsx';

const FILTERS: (Status | 'all')[] = ['all', ...PROPOSAL_STATUSES];
const isFilter = (v: unknown): v is Status | 'all' => typeof v === 'string' && (FILTERS as string[]).includes(v);

export default async function ProposalsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const viewer = await requirePage('policy:read');
  const tz = await panelTimeZone();
  const sp = await searchParams;
  const filter = isFilter(sp.status) ? sp.status : 'all';
  const { items, total } = await listProposals(await liveDb(), { ...(filter === 'all' ? {} : { status: filter }), limit: 100 });
  const views = items.map((p) => proposalView(p));
  return (
    <>
      <PageHeader title="Proposals">
        Changes to the policy proposed by users and agent tokens. Nothing is applied until a superadmin approves it with a fresh authenticator code; the apply then re-checks everything and refuses if the document changed.
      </PageHeader>
      <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {FILTERS.map((f) => (
            <Link
              key={f}
              href={f === 'all' ? '/proposals' : `/proposals?status=${f}`}
              className={`rounded-full border px-3 py-1 text-sm ${
                f === filter
                  ? 'border-sky-500 bg-sky-50 text-sky-900 dark:bg-sky-500/15 dark:text-sky-200'
                  : 'border-slate-300 text-slate-600 hover:bg-slate-100 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
              }`}
            >
              {f}
            </Link>
          ))}
        </div>
        {roleHas(viewer.role, 'rules:propose') ? (
          <Link href="/proposals/new" className={buttonClass}>
            Propose a change
          </Link>
        ) : null}
      </div>
      {views.length === 0 ? (
        <Empty>No proposals match.</Empty>
      ) : (
        <>
          <Table head={['Proposal', 'Status', 'Change', 'Widening', 'By', 'Made', 'Expires']}>
            {views.map((p) => (
              <tr key={p.id}>
                <Td>
                  <Link href={`/proposals/${encodeURIComponent(p.id)}`} className="text-sky-700 hover:underline dark:text-sky-300">
                    <Mono>{p.id}</Mono>
                  </Link>
                </Td>
                <Td>
                  <ProposalStatus status={p.status} />
                </Td>
                <Td>
                  <span className="flex flex-col gap-1">
                    <Badge tone={p.op === 'create' ? 'violet' : 'blue'}>{p.op}</Badge>
                    <Mono>{p.docId}</Mono>
                  </span>
                </Td>
                <Td>
                  <WideningFlags flags={p.review.widening} compact />
                </Td>
                <Td>
                  <span className="text-xs">
                    {p.by.kind === 'token' ? `token (${p.by.tokenKind ?? '?'}): ${p.by.purpose ?? ''}` : 'panel user'}
                    <span className="block text-slate-500">
                      <Mono>{p.by.userId}</Mono>
                    </span>
                  </span>
                </Td>
                <Td className="text-xs">{fmtTime(p.at, tz)}</Td>
                <Td className="text-xs">{p.status === 'pending' ? fmtTime(p.expiresAt, tz) : '—'}</Td>
              </tr>
            ))}
          </Table>
          {total > views.length ? <p className="mt-3 text-xs text-slate-500">Showing the latest {views.length} of {total}.</p> : null}
        </>
      )}
    </>
  );
}
