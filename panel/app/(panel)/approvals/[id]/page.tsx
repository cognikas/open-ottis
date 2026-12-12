import Link from 'next/link';
import { notFound } from 'next/navigation';
import { decisionMode, getApproval } from '../../../../lib/server/approvals.ts';
import { panelTimeZone } from '../../../../lib/server/time-zone.ts';
import { requireCarlosPage } from '../../../../lib/server/carlos-guard.ts';
import { liveDb } from '../../../../lib/server/db.ts';
import { isValid } from '../../../../lib/server/validate.ts';
import { ApprovalDetail } from '../../../../components/Carlos.tsx';
import { ApprovalDecision, LivePage } from '../../../../components/CarlosActions.tsx';
import { PageHeader } from '../../../../components/ui.tsx';

// One tool approval (docs/phase-2b.md §7): the owner only.
export default async function ApprovalPage({ params }: { params: Promise<{ id: string }> }) {
  await requireCarlosPage('approval');
  const tz = await panelTimeZone();
  let id: string;
  try {
    id = decodeURIComponent((await params).id);
  } catch {
    notFound();
  }
  if (!isValid('toolApprovalId', { id })) notFound();
  const a = await getApproval(await liveDb(), id, new Date());
  if (!a) notFound();
  const open = a.status === 'pending' || a.status === 'approved';
  return (
    <>
      <LivePage />
      <PageHeader title="Approval">
        <Link className="text-sky-700 hover:underline dark:text-sky-400" href="/approvals">
          All approvals
        </Link>
      </PageHeader>
      <ApprovalDetail a={a} tz={tz} decision={open ? <ApprovalDecision id={a.id} mode={decisionMode(a)} /> : undefined} />
    </>
  );
}
