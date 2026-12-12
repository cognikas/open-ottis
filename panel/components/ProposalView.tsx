// A proposal rendered from its data (docs/phase-2.md §3). Values and the reason are shown as text,
// never HTML. No hooks, no server imports.
import type { ReactNode } from 'react';
import { Badge, Card, Empty, Mono, Table, Td } from './ui.tsx';

type Tone = 'green' | 'amber' | 'red' | 'slate' | 'blue' | 'violet';

const PROPOSAL_TONES: Record<string, Tone> = {
  pending: 'amber',
  approved: 'blue',
  applied: 'green',
  refused: 'red',
  rejected: 'slate',
  expired: 'slate',
  withdrawn: 'slate',
};

export function ProposalStatus({ status }: { status: string }) {
  return <Badge tone={PROPOSAL_TONES[status] ?? 'slate'}>{status}</Badge>;
}

/** Fields of the change that reach a model's prompt: flagged apart. */
export function PromptFlags({ fields }: { fields: string[] }) {
  if (fields.length === 0) return null;
  return (
    <div className="rounded-lg border border-violet-300 bg-violet-50 p-3 text-sm text-violet-900 dark:border-violet-500/30 dark:bg-violet-500/10 dark:text-violet-200">
      <p className="font-semibold">This change reaches a model&rsquo;s prompt.</p>
      <p className="mt-1">
        Text in {fields.map((f, i) => (
          <span key={f}>
            {i ? ', ' : ''}
            <Mono>{f}</Mono>
          </span>
        ))}{' '}
        is read by a model as instructions. Read it word by word: it can try to steer the model, whatever the rules say.
      </p>
    </div>
  );
}

export function WideningFlags({ flags, compact = false }: { flags: string[]; compact?: boolean }) {
  if (flags.length === 0) return <Badge tone="green">no widening</Badge>;
  if (compact) return <Badge tone="red" title={flags.join(', ')}>{`widens: ${flags.length}`}</Badge>;
  return (
    <div className="flex flex-wrap gap-1.5">
      {flags.map((f) => (
        <Badge key={f} tone="red" title="This can let more through">
          {f === 'new' ? 'new document' : `widens ${f}`}
        </Badge>
      ))}
    </div>
  );
}

/** A value as text: strings as they are, anything else as JSON. */
export function Value({ value }: { value: unknown }) {
  if (value === undefined) return <span className="text-xs italic text-slate-400">(absent)</span>;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <pre className="max-h-64 max-w-xl overflow-auto whitespace-pre-wrap break-words font-mono text-xs">{text}</pre>;
}

export interface ChangeRow {
  field: string;
  now: unknown;
  /** False: the old value was not recorded, which is not "absent". */
  nowRecorded?: boolean;
  proposed: unknown;
  removed: boolean;
  widening: boolean;
  /** A list compared item by item on the full values (masked here): kept, added or removed. */
  items?: { value: unknown; mark: 'kept' | 'added' | 'removed' }[] | null;
  /** Paths whose values differ though their masks look the same. */
  maskedDiffers?: string[];
  /** The field reaches a model's prompt. */
  prompt?: boolean;
}

const MARK_TONES: Record<string, Tone> = { kept: 'slate', added: 'red', removed: 'amber' };

/** A list as compared on the server: each item with its mark. */
function MarkedItems({ items }: { items: NonNullable<ChangeRow['items']> }) {
  if (items.length === 0) return <span className="text-xs italic text-slate-400">(empty list)</span>;
  return (
    <ul className="space-y-1">
      {items.map((it, i) => (
        <li key={i} className="flex items-start gap-2">
          <Badge tone={MARK_TONES[it.mark] ?? 'slate'}>{it.mark}</Badge>
          <span className={`font-mono text-xs ${it.mark === 'removed' ? 'line-through' : ''}`}>{typeof it.value === 'string' ? it.value : JSON.stringify(it.value)}</span>
        </li>
      ))}
    </ul>
  );
}

/** `nowTitle`: "Now" (live document, while open) or "Before" (values recorded at creation). */
export function ChangeTable({ op, rows, nowTitle = 'Now' }: { op: 'create' | 'update'; rows: ChangeRow[]; nowTitle?: 'Now' | 'Before' }) {
  if (rows.length === 0) return <Empty>No fields.</Empty>;
  return (
    <Table head={op === 'create' ? ['Field', 'Value'] : ['Field', nowTitle, 'Proposed']}>
      {rows.map((r) => (
        <tr key={r.field} className={r.widening || r.maskedDiffers?.length ? 'bg-rose-50 dark:bg-rose-500/10' : ''}>
          <Td>
            <Mono>{r.field}</Mono>
            {r.widening ? (
              <span className="ml-2">
                <Badge tone="red">widens</Badge>
              </span>
            ) : null}
            {r.prompt ? (
              <span className="ml-2">
                <Badge tone="violet">prompt</Badge>
              </span>
            ) : null}
            {r.maskedDiffers?.length ? (
              <span className="mt-1 block">
                <Badge tone="red" title="The full values differ; their masked forms look the same">
                  differs (masked)
                </Badge>
                <span className="mt-1 block font-mono text-xs text-rose-700 dark:text-rose-300">{r.maskedDiffers.join(', ')}</span>
              </span>
            ) : null}
          </Td>
          {op === 'update' ? (
            <Td>
              {r.nowRecorded === false ? (
                <span className="text-xs italic text-slate-400" title="This proposal was made before the old values were recorded">
                  (not recorded)
                </span>
              ) : (
                <Value value={r.now} />
              )}
            </Td>
          ) : null}
          <Td>
            {r.removed ? (
              <span className="text-xs font-medium text-rose-700 dark:text-rose-300">(removed)</span>
            ) : r.items ? (
              <MarkedItems items={r.items} />
            ) : (
              <Value value={r.proposed} />
            )}
          </Td>
        </tr>
      ))}
    </Table>
  );
}

export interface VerdictChange {
  check: string;
  target: string;
  before: { verdict: string; ruleId: string } | null;
  after: { verdict: string; ruleId: string } | null;
}

function Verdict({ v }: { v: { verdict: string; ruleId: string } | null }) {
  if (!v) return <span className="text-xs italic text-slate-400">(no such check)</span>;
  const tone: Tone = v.verdict === 'allow' ? 'green' : v.verdict === 'ask' ? 'amber' : 'red';
  return (
    <span className="flex flex-col gap-1">
      <Badge tone={tone}>{v.verdict}</Badge>
      <Mono>{v.ruleId}</Mono>
    </span>
  );
}

export function VerdictsTable({ verdicts }: { verdicts: { ok: boolean; error?: string; total?: number; changed?: VerdictChange[]; more?: number } | null }) {
  if (!verdicts) return <Empty>No verdicts: the change did not pass its checks.</Empty>;
  if (!verdicts.ok) return <p className="text-sm text-rose-700 dark:text-rose-300">The engine could not be asked: {verdicts.error ?? 'unknown error'}.</p>;
  const changed = verdicts.changed ?? [];
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        {changed.length === 0 ? `None of the ${verdicts.total ?? 0} spot checks changes its verdict.` : `${changed.length} of ${verdicts.total ?? 0} spot checks change.`}
        {verdicts.more ? ` ${verdicts.more} more not listed.` : ''}
      </p>
      {changed.length ? (
        <Table head={['Check', 'Target', 'Before', 'After']}>
          {changed.map((c) => (
            <tr key={`${c.check}|${c.target}`}>
              <Td>{c.check}</Td>
              <Td>
                <Mono>{c.target}</Mono>
              </Td>
              <Td>
                <Verdict v={c.before} />
              </Td>
              <Td>
                <Verdict v={c.after} />
              </Td>
            </tr>
          ))}
        </Table>
      ) : null}
    </div>
  );
}

export interface ChecksView {
  ok: boolean;
  ruleset: string[];
  directory: { ok: boolean; error?: string };
  problems: { added: { kind: string; detail?: string }[]; existing: number; failClosed?: { kind: string; detail?: string }[] };
  loader: { ok: boolean; error?: string };
}

export function ChecksSummary({ checks }: { checks: ChecksView | null }) {
  if (!checks) return <Empty>Not checked.</Empty>;
  const line = (ok: boolean, label: string, detail?: ReactNode) => (
    <li className="flex items-start gap-2">
      <Badge tone={ok ? 'green' : 'red'}>{ok ? 'ok' : 'fails'}</Badge>
      <span>
        {label}
        {detail ? <span className="block text-xs text-slate-500 dark:text-slate-400">{detail}</span> : null}
      </span>
    </li>
  );
  return (
    <ul className="space-y-2 text-sm">
      {line(checks.ruleset.length === 0, 'Ruleset (every action keeps a catch-all, rules valid)', checks.ruleset.slice(0, 5).join('; '))}
      {line(checks.directory.ok, 'Directory builds', checks.directory.error)}
      {line(
        checks.problems.added.length === 0,
        'No new directory problems',
        checks.problems.added.length
          ? checks.problems.added.slice(0, 5).map((p) => `${p.kind}${p.detail ? `: ${p.detail}` : ''}`).join('; ')
          : checks.problems.existing
            ? `${checks.problems.existing} problem(s) the policy already has today`
            : undefined,
      )}
      {line(checks.loader.ok, 'The loader accepts it (locked rules present and unchanged)', checks.loader.error)}
      {checks.problems.failClosed?.length ? (
        <li className="flex items-start gap-2">
          <Badge tone="amber">fails closed</Badge>
          <span>
            This change only ends a grant: {checks.problems.failClosed.length} route(s) or monitored chat(s) it covered stop (nothing goes through them).
            <span className="block text-xs text-slate-500 dark:text-slate-400">
              {checks.problems.failClosed.slice(0, 5).map((p) => `${p.kind}${p.detail ? `: ${p.detail}` : ''}`).join('; ')}
            </span>
          </span>
        </li>
      ) : null}
    </ul>
  );
}

/** The proposer's reason: plain text, never treated as instructions. */
export function Reason({ text }: { text: string }) {
  return (
    <Card title="Reason, as the proposer wrote it">
      <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">Plain text from the proposer. Judge the change by the data above, not by this text.</p>
      <p className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 text-sm dark:bg-slate-950">{text}</p>
    </Card>
  );
}
