// The owner's views (docs/phase-2b.md §7): approval, talk thread, Stop notice. Presentational only;
// values are rendered as text, hidden characters made visible (lib/ui/text.ts).
import type { ReactNode } from 'react';
import type { ApprovalView } from '../lib/server/approvals.ts';
import type { TalkLineView } from '../lib/server/talk.ts';
import { fmtTime } from '../lib/ui/format.ts';
import { visibleText } from '../lib/ui/text.ts';
import { Badge, Card, Mono } from './ui.tsx';

type Tone = 'green' | 'amber' | 'red' | 'slate' | 'blue' | 'violet';

const APPROVAL_TONES: Record<string, Tone> = {
  pending: 'amber',
  approved: 'blue',
  executing: 'violet',
  executed: 'green',
  rejected: 'red',
  expired: 'slate',
};

export function ApprovalStatusBadge({ status, fresh }: { status: string; fresh?: boolean }) {
  const label = status === 'approved' && fresh === false ? 'approved, not run' : status === 'executed' ? 'used' : status;
  return <Badge tone={APPROVAL_TONES[status] ?? 'slate'}>{label}</Badge>;
}

export const TOOL_LABELS: Record<string, string> = { send_message: 'Send a message', relay: 'Pass on a message' };

/** Text as stored, line breaks kept, hidden characters shown as [U+XXXX] with a warning. */
export function ShownText({ text, className = '' }: { text: string; className?: string }) {
  const v = visibleText(text);
  return (
    <>
      {v.hidden > 0 ? (
        <p className="mb-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          This text holds {v.hidden} invisible or control character{v.hidden === 1 ? '' : 's'}, shown as [U+…].
        </p>
      ) : null}
      <p className={`whitespace-pre-wrap break-words ${className}`}>{v.text}</p>
    </>
  );
}

/** A name as stored, hidden characters and fillers shown as [U+XXXX]. */
const shownName = (name: string): string => visibleText(name).text;

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs font-medium text-slate-500">{label}</dt>
      <dd className="mt-0.5 text-sm">{children}</dd>
    </div>
  );
}

/** One approval: what would go out, to whom, why Ottis asks, and what woke it. */
export function ApprovalDetail({ a, tz, decision }: { a: ApprovalView; tz: string; decision?: ReactNode }) {
  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2">
        <ApprovalStatusBadge status={a.status} fresh={a.fresh} />
        <span className="text-sm font-medium">{a.tool ? TOOL_LABELS[a.tool] : 'Unknown action'}</span>
        <span className="text-xs text-slate-500">asked {fmtTime(a.at, tz)}</span>
      </div>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field label="To">
          {shownName(a.to.name)} {a.to.kind === 'session' ? <Badge>session</Badge> : null}
        </Field>
        {a.from ? (
          <Field label="The original is in">
            {shownName(a.from.name)} {a.from.kind === 'media' ? <Badge>media</Badge> : null}
          </Field>
        ) : null}
      </dl>
      <section className="mt-4">
        <h3 className="mb-1 text-xs font-medium text-slate-500">{a.tool === 'relay' ? 'The message it would pass on, verbatim' : 'The message, exactly as it would go out'}</h3>
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm dark:border-slate-700 dark:bg-slate-950">
          <ShownText text={a.text} />
        </div>
      </section>
      <dl className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field label="Why Ottis asks">
          {a.ruleId ? <Mono>{a.ruleId}</Mono> : '—'}
          {a.reason ? <span className="ml-2 text-slate-600 dark:text-slate-400">{visibleText(a.reason).text}</span> : null}
        </Field>
        {a.approvedAt ? <Field label="Approved">{fmtTime(a.approvedAt, tz)}</Field> : null}
        {a.rejectedAt ? <Field label="Rejected">{fmtTime(a.rejectedAt, tz)}</Field> : null}
        {a.executedAt ? <Field label="Used">{fmtTime(a.executedAt, tz)}</Field> : null}
        {a.expiredAt ? <Field label="Expired">{fmtTime(a.expiredAt, tz)}</Field> : null}
      </dl>
      {a.trigger ? (
        <section className="mt-4">
          <h3 className="mb-1 text-xs font-medium text-slate-500">What woke Ottis</h3>
          <div className="rounded-lg border border-slate-200 p-3 text-sm dark:border-slate-700">
            <p className="mb-1 text-xs text-slate-500">
              {[a.trigger.sender ? shownName(a.trigger.sender) : null, a.trigger.chat ? `in ${shownName(a.trigger.chat)}` : null, a.trigger.time ? shownName(a.trigger.time) : null]
                .filter(Boolean)
                .join(' · ') || 'No details'}
            </p>
            {a.trigger.text !== null ? <ShownText text={a.trigger.text} /> : <p className="text-slate-500">No text.</p>}
          </div>
        </section>
      ) : null}
      {decision ? <div className="mt-5 border-t border-slate-200 pt-4 dark:border-slate-800">{decision}</div> : null}
    </Card>
  );
}

const KIND_LABELS: Record<string, string> = { reply: 'reply', 'tell-in-session': 'for you', notice: 'notice' };
const STATE_LABELS: Record<string, string> = { waiting: 'waiting for Ottis', taken: 'received', 'not-picked-up': 'not picked up' };
const STATE_TONES: Record<string, 'green' | 'amber' | 'slate'> = { waiting: 'amber', taken: 'green', 'not-picked-up': 'slate' };

/** The thread: the owner's lines on the right, Ottis's on the left. */
export function TalkThread({ lines, tz }: { lines: TalkLineView[]; tz: string }) {
  if (!lines.length) return <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-sm text-slate-500 dark:border-slate-700">Nothing yet. Write to Ottis below.</p>;
  return (
    <ol className="space-y-3" aria-label="Talk thread">
      {lines.map((l) => {
        const mine = l.author === 'you';
        return (
          <li key={l.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
            <div
              className={`max-w-[85%] rounded-xl border p-3 text-sm shadow-sm ${
                mine ? 'border-sky-200 bg-sky-50 dark:border-sky-500/30 dark:bg-sky-500/10' : l.author === 'ottis' ? 'border-slate-200 bg-white dark:border-slate-700 dark:bg-slate-900' : 'border-dashed border-slate-300 bg-slate-50 dark:border-slate-700 dark:bg-slate-950'
              }`}
            >
              <p className="mb-1 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                <span className="font-medium text-slate-700 dark:text-slate-300">{mine ? 'You' : l.author === 'ottis' ? 'Ottis' : 'Another panel user'}</span>
                <span>{fmtTime(l.at, tz)}</span>
                {l.kind ? <Badge>{KIND_LABELS[l.kind] ?? l.kind}</Badge> : null}
                {l.state === 'not-used' ? (
                  <Badge tone="red" title={l.why ?? undefined}>
                    not used: {l.why}
                  </Badge>
                ) : l.state ? (
                  <Badge tone={STATE_TONES[l.state] ?? 'slate'} title={l.state === 'not-picked-up' ? 'Older than Ottis reads: write it again if it still matters.' : undefined}>
                    {STATE_LABELS[l.state]}
                  </Badge>
                ) : null}
              </p>
              <ShownText text={l.text} />
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** Shown on the owner pages while Ottis is stopped. */
export function StoppedNotice({ running, present, what }: { running: boolean; present: boolean; what: string }) {
  if (running) return null;
  return (
    <p className="mb-6 rounded-lg border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200">
      {present ? 'Ottis is stopped (the Stop switch is off): ' : 'The Stop switch is missing, so Ottis reads as stopped: '}
      {what}
    </p>
  );
}
