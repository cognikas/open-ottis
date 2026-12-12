import Link from 'next/link';
import { decisionMode, listApprovals } from '../../../lib/server/approvals.ts';
import { panelTimeZone } from '../../../lib/server/time-zone.ts';
import { requireCarlosPage } from '../../../lib/server/carlos-guard.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { readStopSwitch } from '../../../lib/server/stop-switch.ts';
import { fmtTime } from '../../../lib/ui/format.ts';
import { ApprovalDetail, ApprovalStatusBadge, StoppedNotice, TOOL_LABELS } from '../../../components/Carlos.tsx';
import { ApprovalDecision, LivePage } from '../../../components/CarlosActions.tsx';
import { Empty, PageHeader, Table, Td } from '../../../components/ui.tsx';

// The owner's tool approvals (docs/phase-2b.md §7).
export default async function ApprovalsPage() {
  await requireCarlosPage('approvals');
  const tz = await panelTimeZone();
  const db = await liveDb();
  const now = new Date();
  const [{ open, recent }, stop] = await Promise.all([listApprovals(db, now), readStopSwitch(db)]);
  return (
    <>
      <LivePage refreshMs={15_000} />
      <PageHeader title="Approvals">
        Sends and relays Ottis would make as you, held for your approval. Each is shown exactly as it would go out. Approving takes an authenticator
        code for that approval; Ottis then runs it once, within 15 minutes. Unanswered, an approval expires after 24 hours.
      </PageHeader>
      <StoppedNotice running={stop.running} present={stop.present} what="an approval is not run while it is off." />
      <div className="space-y-6">
        {open.length ? (
          open.map((a) => (
            <ApprovalDetail
              tz={tz}
              key={a.id}
              a={a}
              decision={
                a.status === 'pending' || a.status === 'approved' ? (
                  <ApprovalDecision id={a.id} mode={decisionMode(a)} />
                ) : (
                  <p className="text-sm text-slate-600 dark:text-slate-400">Ottis is running it now.</p>
                )
              }
            />
          ))
        ) : (
          <Empty>Nothing waits for your approval.</Empty>
        )}
        <section>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Recent</h2>
          {recent.length ? (
            <Table head={['Asked', 'Action', 'To', 'Status']}>
              {recent.map((a) => (
                <tr key={a.id}>
                  <Td>
                    <Link className="text-sky-700 hover:underline dark:text-sky-400" href={`/approvals/${encodeURIComponent(a.id)}`}>
                      {fmtTime(a.at, tz)}
                    </Link>
                  </Td>
                  <Td>{a.tool ? TOOL_LABELS[a.tool] : 'Unknown'}</Td>
                  <Td>{a.to.name}</Td>
                  <Td>
                    <ApprovalStatusBadge status={a.status} />
                  </Td>
                </tr>
              ))}
            </Table>
          ) : (
            <Empty>None yet.</Empty>
          )}
        </section>
      </div>
    </>
  );
}
