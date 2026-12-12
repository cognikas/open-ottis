'use client';

// Proposals: the propose form and the decision buttons.
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { applyProposalAction, approveProposalAction, createProposalAction, rejectProposalAction, withdrawProposalAction } from '../app/actions/proposals.ts';
import { refusalText } from '../lib/ui/format.ts';
import { Card, buttonClass, dangerButtonClass, inputClass, secondaryButtonClass } from './ui.tsx';

const EXAMPLES = {
  update: '{\n  "set": { "priority": 640 },\n  "unset": []\n}',
  create: '{\n  "doc": {\n    "action": "wake",\n    "priority": 700,\n    "effect": "deny",\n    "when": { "all": [{ "path": "message.type", "op": "eq", "value": "sticker" }] },\n    "reason": "stickers",\n    "obligations": [],\n    "enabled": true\n  }\n}',
};

export function ProposalForm({ collections }: { collections: string[] }) {
  const router = useRouter();
  const [op, setOp] = useState<'update' | 'create'>('update');
  const [collection, setCollection] = useState(collections[0] ?? 'rules');
  const [docId, setDocId] = useState('');
  const [base, setBase] = useState('');
  const [change, setChange] = useState(EXAMPLES.update);
  const [reason, setReason] = useState('');
  const [message, setMessage] = useState<{ text: string; detail: string | null } | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await createProposalAction({ op, collection, docId: docId.trim(), changeJson: change, reason, ...(base.trim() ? { base: base.trim() } : {}) });
      if (!r.ok) return setMessage({ text: refusalText(r.error), detail: null });
      if (!r.id) return setMessage({ text: r.problem ?? 'That proposal was not accepted.', detail: r.detail });
      router.push(`/proposals/${encodeURIComponent(r.id)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="New proposal">
      <form onSubmit={submit} className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Operation</span>
            <select
              className={inputClass}
              value={op}
              onChange={(e) => {
                const next = e.target.value === 'create' ? 'create' : 'update';
                setOp(next);
                setChange(EXAMPLES[next]);
              }}
            >
              <option value="update">update an existing document</option>
              <option value="create">create a new document</option>
            </select>
          </label>
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Collection</span>
            <select className={inputClass} value={collection} onChange={(e) => setCollection(e.target.value)}>
              {collections.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Document id</span>
          <input className={`${inputClass} font-mono`} value={docId} onChange={(e) => setDocId(e.target.value)} placeholder="rule:wake.trivial" maxLength={200} required />
          <span className="mt-1 block text-xs text-slate-500">As the panel shows it (a masked id works). For a create, the new id.</span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Base (optional)</span>
          <input className={`${inputClass} font-mono`} value={base} onChange={(e) => setBase(e.target.value)} placeholder="the document's updatedAt you read" maxLength={30} />
          <span className="mt-1 block text-xs text-slate-500">If given, the proposal is refused when the document has changed since.</span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Change (JSON)</span>
          <textarea className={`${inputClass} font-mono text-xs`} rows={12} value={change} onChange={(e) => setChange(e.target.value)} spellCheck={false} required />
          <span className="mt-1 block text-xs text-slate-500">
            Update: <code>{'{"set": {...}, "unset": [...]}'}</code> on top-level fields. Create: <code>{'{"doc": {...}}'}</code> without timestamps. Never _id, createdAt, updatedAt or locked; never a locked rule; no deletes (disable, revoke or close instead).
          </span>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Reason</span>
          <textarea className={inputClass} rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} required />
        </label>
        {message ? (
          <p className="text-sm text-rose-600 dark:text-rose-400">
            {message.text}
            {message.detail ? <span className="mt-1 block font-mono text-xs">{message.detail}</span> : null}
          </p>
        ) : null}
        <button type="submit" className={buttonClass} disabled={busy || !docId.trim() || !reason.trim()}>
          Propose
        </button>
      </form>
    </Card>
  );
}

type Applied =
  | { ok: true; status: 'applied' | 'refused' | 'unknown' | 'expired' | 'code-invalid' | 'code-reused' | 'locked'; code: string | null; widening: number; reconciled: boolean }
  | { ok: false; error: string };

function appliedText(r: Applied): string {
  if (!r.ok) {
    if (r.error === 'conflict') return 'It is no longer pending (or another apply is running).';
    if (r.error === 'unavailable') return 'Not applied: the policy writer is unavailable. Nothing was written; it stays approved.';
    return refusalText(r.error);
  }
  switch (r.status) {
    case 'code-invalid':
      return 'That code was not accepted. Nothing was done.';
    case 'code-reused':
      return 'That code was already used. Wait for the next one. Nothing was done.';
    case 'locked':
      return 'Too many wrong codes: your sessions were ended.';
    case 'refused':
      return `Refused, nothing written (${r.code ?? 'refused'}).`;
    case 'unknown':
      return 'The outcome is unknown: the connection broke while the change was being committed. It may or may not be written. "Apply again" (with a new code) records it as applied if it was, and writes it if it was not.';
    case 'expired':
      return 'The approval is more than 24 hours old: the proposal expired. Nothing was written.';
    default: {
      const how = r.reconciled ? 'It had already been written; now recorded as applied.' : 'Applied.';
      return r.widening ? `${how} It widens access (${r.widening}); an alert was raised.` : how;
    }
  }
}

export function ProposalActions({ id, status, canDecide, canWithdraw }: { id: string; status: string; canDecide: boolean; canWithdraw: boolean }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const codeReady = /^[0-9]{6}$/.test(code);

  async function run(fn: () => Promise<string>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await fn());
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  // Each approval takes its own single-use code, cleared once sent.
  const decide = (action: typeof approveProposalAction, ask: string | null) =>
    run(async () => {
      if (ask && !confirm(ask)) return 'Not approved.';
      const entered = code;
      setCode('');
      return appliedText(await action({ id, code: entered }));
    });
  const approve = () => decide(approveProposalAction, 'Approve this change and apply it now?');
  const applyAgain = () => decide(applyProposalAction, null);
  const reject = () =>
    run(async () => {
      if (!confirm('Reject this proposal?')) return 'Not rejected.';
      const r = await rejectProposalAction(id);
      return r.ok ? 'Rejected.' : r.error === 'conflict' ? 'It can no longer be rejected.' : refusalText(r.error);
    });
  const withdraw = () =>
    run(async () => {
      if (!confirm('Withdraw your proposal?')) return 'Not withdrawn.';
      const r = await withdrawProposalAction(id);
      return r.ok ? 'Withdrawn.' : r.error === 'conflict' ? 'It is no longer pending.' : refusalText(r.error);
    });

  const buttons = [];
  if (canDecide && status === 'pending') {
    buttons.push(
      <button key="approve" type="button" className={buttonClass} onClick={approve} disabled={busy || !codeReady}>
        Approve and apply
      </button>,
      <button key="reject" type="button" className={dangerButtonClass} onClick={reject} disabled={busy}>
        Reject
      </button>,
    );
  }
  if (canDecide && status === 'approved') {
    buttons.push(
      <button key="apply" type="button" className={buttonClass} onClick={applyAgain} disabled={busy || !codeReady}>
        Apply again
      </button>,
      <button key="reject" type="button" className={dangerButtonClass} onClick={reject} disabled={busy}>
        Reject
      </button>,
    );
  }
  if (canWithdraw && status === 'pending') {
    buttons.push(
      <button key="withdraw" type="button" className={secondaryButtonClass} onClick={withdraw} disabled={busy}>
        Withdraw
      </button>,
    );
  }
  if (buttons.length === 0 && !message) return null;
  return (
    <Card title="Decision">
      {canDecide && (status === 'pending' || status === 'approved') ? (
        <label className="mb-3 block text-sm">
          <span className="mb-1 block text-slate-600 dark:text-slate-400">
            {status === 'pending'
              ? 'Approving applies the change at once, through the guarded write. Enter an authenticator code for this approval (each code works once).'
              : 'Apply again with a new authenticator code (each code works once). Approved proposals expire 24 hours after approval.'}
          </span>
          <input
            className={`${inputClass} w-40 font-mono tracking-widest`}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder="000000"
            aria-label="Authenticator code for this approval"
          />
        </label>
      ) : null}
      <div className="flex flex-wrap gap-2">{buttons}</div>
      {message ? <p className="mt-3 text-sm">{message}</p> : null}
    </Card>
  );
}
