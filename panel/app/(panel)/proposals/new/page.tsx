import Link from 'next/link';
import { requirePage } from '../../../../lib/server/guard.ts';
import { POLICY_COLLECTIONS } from '../../../../lib/server/collections.ts';
import { ProposalForm } from '../../../../components/Proposals.tsx';
import { PageHeader } from '../../../../components/ui.tsx';

export default async function NewProposalPage() {
  await requirePage('rules:propose');
  return (
    <>
      <PageHeader title="Propose a change">
        One document per proposal. It is checked now (schema, locked rules, the whole policy with your change) and waits for a superadmin, for 7 days at most. <Link href="/proposals" className="text-sky-700 hover:underline dark:text-sky-300">Back to the proposals</Link>
      </PageHeader>
      <div className="max-w-3xl">
        <ProposalForm collections={[...POLICY_COLLECTIONS]} />
      </div>
    </>
  );
}
