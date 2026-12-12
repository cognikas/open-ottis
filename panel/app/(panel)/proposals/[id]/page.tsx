import Link from 'next/link';
import { notFound } from 'next/navigation';
import { roleHas } from '../../../../lib/server/access.ts';
import { panelTimeZone } from '../../../../lib/server/time-zone.ts';
import { auth } from '../../../../lib/server/auth-next.ts';
import { liveDb } from '../../../../lib/server/db.ts';
import { requirePage } from '../../../../lib/server/guard.ts';
import { maskDeep } from '../../../../lib/server/mask.ts';
import { proposalDigestKey } from '../../../../lib/server/policy-writer.ts';
import { baselineOf, changeRows } from '../../../../lib/server/proposal-compare.ts';
import { getProposal, hiddenDocs, liveReview, neverShown, proposalView } from '../../../../lib/server/proposals.ts';
import { tokenStanding } from '../../../../lib/server/token-service.ts';
import type { TokenStanding } from '../../../../lib/server/tokens.ts';
import { isValid } from '../../../../lib/server/validate.ts';
import { fmtTime } from '../../../../lib/ui/format.ts';
import { ProposalActions } from '../../../../components/Proposals.tsx';
import { ChangeTable, ChecksSummary, PromptFlags, ProposalStatus, Reason, VerdictsTable, WideningFlags } from '../../../../components/ProposalView.tsx';
import type { ChecksView, VerdictChange } from '../../../../components/ProposalView.tsx';
import { Badge, Card, Mono, PageHeader } from '../../../../components/ui.tsx';

const STANDING: Record<TokenStanding, { text: string; tone: 'green' | 'red' | 'amber' }> = {
  active: { text: 'token active', tone: 'green' },
  revoked: { text: 'token revoked', tone: 'red' },
  expired: { text: 'token expired', tone: 'red' },
  owner: { text: 'token owner banned or demoted', tone: 'red' },
  unknown: { text: 'token not found', tone: 'red' },
};

export default async function ProposalPage({ params }: { params: Promise<{ id: string }> }) {
  const viewer = await requirePage('policy:read');
  const tz = await panelTimeZone();
  let id: string;
  try {
    id = decodeURIComponent((await params).id);
  } catch {
    notFound();
  }
  if (!isValid('proposalId', { id })) notFound();
  const db = await liveDb();
  const p = await getProposal(db, id);
  if (!p) notFound();
  const { live, stored } = await liveReview(db, p, { digestKey: proposalDigestKey() });
  const superadmin = roleHas(viewer.role, 'rules:approve');
  // Excluded persons (and their chats) are shown by id only, except to the superadmins who decide.
  const hide = !superadmin && hiddenDocs(stored).has(p.docId);
  const view = proposalView(p, { hide });
  const open = p.status === 'pending' || p.status === 'approved';
  const review = live.review ? maskDeep(live.review) : null;
  const widening = open ? (review?.widening ?? view.review.widening) : view.review.widening;
  const prompt = (open ? review?.prompt : undefined) ?? view.review.prompt ?? [];
  const current = (stored[p.collection] ?? []).find((d) => d._id === p.docId) ?? null;
  // Open: against the live document. Decided: against the values recorded at creation.
  const baseline = baselineOf(p, open, current);
  // Compared on the full values on the server; only masked values and markers are rendered.
  const rows = changeRows(p, baseline.values, { widening, prompt, hide, neverShown: (f) => neverShown(p.collection, f), recorded: baseline.recorded });
  const check = maskDeep(live.check);
  // A token's proposal stands only while its token is active and its owner not banned.
  const standing = p.by.kind === 'token' && p.by.tokenId ? await tokenStanding(auth(), p.by.tokenId) : null;
  return (
    <>
      <PageHeader title="Proposal">
        <Link href="/proposals" className="text-sky-700 hover:underline dark:text-sky-300">
          All proposals
        </Link>
      </PageHeader>
      <div className="grid gap-6 xl:grid-cols-3">
        <div className="space-y-6 xl:col-span-2">
          <Card>
            <div className="flex flex-wrap items-center gap-2">
              <ProposalStatus status={view.status} />
              <Badge tone={view.op === 'create' ? 'violet' : 'blue'}>{view.op}</Badge>
              <Badge>{view.collection}</Badge>
              <Mono>{view.docId}</Mono>
            </div>
            <p className="mt-2 text-xs text-slate-500">
              <Mono>{view.id}</Mono>
            </p>
            {open && live.changedSince ? (
              <p className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
                The document changed since this proposal was made: the apply will refuse it.
              </p>
            ) : null}
            {open && !check.ok ? (
              <p className="mt-4 rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
                On today&rsquo;s policy this change would be refused: <Mono>{check.code}</Mono>
                {check.detail ? <span className="mt-1 block font-mono text-xs">{check.detail}</span> : null}
              </p>
            ) : null}
            {open && standing !== null && standing !== 'active' ? (
              <p className="mt-4 rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
                The token that made this proposal is no longer active ({STANDING[standing].text}): approving or applying it will be refused.
              </p>
            ) : null}
            {view.refusal ? (
              <p className="mt-4 rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
                The apply was refused, nothing was written: <Mono>{view.refusal.code}</Mono>
              </p>
            ) : null}
          </Card>
          <PromptFlags fields={prompt} />
          <Card title={open ? 'Widening (on today’s policy)' : 'Widening (when proposed)'}>
            <WideningFlags flags={widening} />
          </Card>
          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">The change, field by field</h2>
            {hide ? <p className="mb-2 text-xs text-slate-500">This is an excluded person&rsquo;s document: values are shown to superadmins only.</p> : null}
            {!open && p.op === 'update' ? (
              <p className="mb-2 text-xs text-slate-500">
                {baseline.recorded ? 'Before: the stored values when this proposal was made (an apply replaces exactly these: it refuses a document changed since).' : 'This proposal was made before the old values were recorded.'}
              </p>
            ) : null}
            <ChangeTable op={p.op} rows={rows} nowTitle={baseline.column} />
          </section>
          {open ? (
            <>
              <Card title="The engine’s verdicts, before and after">
                <VerdictsTable verdicts={(review?.verdicts as { ok: boolean; changed?: VerdictChange[] } | undefined) ?? null} />
              </Card>
              <Card title="Checks on the policy with this change">
                <ChecksSummary checks={(review?.checks as ChecksView | undefined) ?? null} />
              </Card>
            </>
          ) : null}
          <Reason text={view.reason} />
        </div>
        <div className="space-y-6">
          <ProposalActions id={view.id} status={view.status} canDecide={superadmin} canWithdraw={roleHas(viewer.role, 'rules:propose') && p.by.id === viewer.userId} />
          <Card title="Record">
            <dl className="space-y-2 text-sm">
              <div>
                <dt className="text-xs font-medium text-slate-500">Proposed by</dt>
                <dd>
                  {view.by.kind === 'token' ? `token (${view.by.tokenKind ?? '?'}): ${view.by.purpose ?? ''}` : 'panel user'} <Mono>{view.by.userId}</Mono>
                  {standing ? (
                    <span className="ml-2">
                      <Badge tone={STANDING[standing].tone}>{STANDING[standing].text}</Badge>
                    </span>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt className="text-xs font-medium text-slate-500">Made</dt>
                <dd>{fmtTime(view.at, tz)}</dd>
              </div>
              {view.status === 'pending' || view.status === 'approved' ? (
                <div>
                  <dt className="text-xs font-medium text-slate-500">{view.status === 'approved' ? 'Approval expires' : 'Expires'}</dt>
                  <dd>{fmtTime(view.expiresAt, tz)}</dd>
                </div>
              ) : null}
              <div>
                <dt className="text-xs font-medium text-slate-500">Made against</dt>
                <dd>{view.base ? fmtTime(view.base, tz) : view.op === 'create' ? 'a new document' : 'a document without updatedAt'}</dd>
              </div>
              {view.decidedBy ? (
                <div>
                  <dt className="text-xs font-medium text-slate-500">Decided by</dt>
                  <dd>
                    <Mono>{view.decidedBy.userId}</Mono> {view.decidedAt ? `at ${fmtTime(view.decidedAt, tz)}` : ''}
                  </dd>
                </div>
              ) : null}
              {view.appliedAt ? (
                <div>
                  <dt className="text-xs font-medium text-slate-500">Applied</dt>
                  <dd>{fmtTime(view.appliedAt, tz)}</dd>
                </div>
              ) : null}
            </dl>
          </Card>
        </div>
      </div>
    </>
  );
}
