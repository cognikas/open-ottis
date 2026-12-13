'use client';

import { useRouter } from 'next/navigation';
import { useId, useState } from 'react';
import type { FormEvent } from 'react';
import { createTokenAction, killSwitchAction, revokeAnyTokenAction, revokeOwnTokenAction } from '../app/actions/tokens.ts';
import type { TokenView } from '../lib/server/tokens.ts';
import { fmtTime, refusalText } from '../lib/ui/format.ts';
import { useTimeZone } from './TimeZone.tsx';
import { useCritical } from './StepUp.tsx';
import { Badge, Card, Empty, Mono, StatusBadge, Table, Td, buttonClass, dangerButtonClass, inputClass, secondaryButtonClass } from './ui.tsx';

type Kind = 'personal' | 'agent' | 'loop' | 'session';
type Limits = Partial<Record<Kind, { defaultDays: number; maxDays: number; perMinute: number }>>;

const SCOPE_HELP: Record<string, string> = {
  'policy:read': 'read the policy (numbers masked)',
  'engine:ask': 'ask the engine for a verdict',
  'alerts:subscribe': 'receive alerts on /ws/alerts',
  'rules:propose': 'propose policy changes (a superadmin approves each one)',
  'tools:loop': "Ottis's loop: every model tool, always with an event",
  'tools:ask-carlos': 'ask Carlos a question',
  'tools:relay': 'post over its routes and download relayed media',
};

function kindHelp(kind: Kind, limits: Limits): string {
  const l = limits[kind];
  if (!l) return '';
  const rate = `${l.perMinute} requests a minute`;
  if (kind === 'personal') return `For you: up to ${l.maxDays} days, ${rate}.`;
  if (kind === 'agent') return `For an agent on the panel's API: up to ${l.maxDays} days, ${rate}; the kill switch revokes it.`;
  if (kind === 'loop')
    return `For Ottis's loop, on the tools service: up to ${l.maxDays} days, ${rate}; one active at a time, so rotating it means revoke, create, update the loop's secret, restart (the loop is down in between; events wait in Mongo); the kill switch revokes it.`;
  return `For one Claude session, on the tools service: up to ${l.maxDays} days, ${rate}; bound to that session; the kill switch revokes it.`;
}

export function TokenCreate({
  kinds,
  scopes,
  limits,
  sessions,
}: {
  kinds: Kind[];
  scopes: Partial<Record<Kind, string[]>>;
  limits: Limits;
  sessions: { id: string; name: string }[];
}) {
  const runCritical = useCritical();
  const router = useRouter();
  const scopeId = useId();
  const [kind, setKind] = useState<Kind>('personal');
  const [purpose, setPurpose] = useState('');
  const [chosen, setChosen] = useState<string[]>([]);
  const [days, setDays] = useState(limits.personal?.defaultDays ?? 30);
  const [sessionId, setSessionId] = useState('');
  const [key, setKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const allowed = scopes[kind] ?? [];

  function pickKind(k: Kind) {
    const next = scopes[k] ?? [];
    setKind(k);
    setDays((d) => Math.min(d, limits[k]?.maxDays ?? 1));
    // A kind with a single scope has it chosen; otherwise keep what the kind allows.
    setChosen((c) => (next.length === 1 ? [...next] : c.filter((s) => next.includes(s))));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const input = { kind, purpose: purpose.trim(), scopes: chosen, expiresInDays: days, ...(kind === 'session' ? { sessionId } : {}) };
      const r = await runCritical(() => createTokenAction(input));
      if (!r.ok) return setMessage(refusalText(r.error));
      if (r.problem || !r.key) return setMessage(r.problem ?? 'That token was not accepted.');
      setKey(r.key);
      setCopied(false);
      setPurpose('');
      setChosen([]);
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  async function copy() {
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  if (key) {
    return (
      <Card title="New token">
        <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          Shown once. Copy it now: it cannot be shown again, only revoked.
        </p>
        <textarea readOnly className={`${inputClass} mt-3 font-mono text-xs`} rows={3} value={key} onFocus={(e) => e.currentTarget.select()} aria-label="New token" />
        <div className="mt-3 flex gap-2">
          <button type="button" className={buttonClass} onClick={copy}>
            {copied ? 'Copied' : 'Copy'}
          </button>
          <button type="button" className={secondaryButtonClass} onClick={() => setKey(null)}>
            Done, hide it
          </button>
        </div>
      </Card>
    );
  }

  const max = limits[kind]?.maxDays ?? 1;
  const needsSession = kind === 'session';
  return (
    <Card title="Create a token">
      <form onSubmit={submit} className="space-y-4">
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Kind</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            {kinds.map((k) => (
              <label key={k} className="flex items-center gap-2">
                <input type="radio" name="kind" checked={kind === k} onChange={() => pickKind(k)} />
                {k}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">{kindHelp(kind, limits)}</p>
        </fieldset>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Purpose (one per token)</span>
          <input className={inputClass} value={purpose} onChange={(e) => setPurpose(e.target.value)} minLength={3} maxLength={60} required placeholder="e.g. laptop alerts" />
        </label>
        {needsSession ? (
          <label className="block text-sm">
            <span className="mb-1 block font-medium">Session (internal Claude sessions only)</span>
            <select className={inputClass} value={sessionId} onChange={(e) => setSessionId(e.target.value)} required>
              <option value="">Choose a session</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name ? `${s.name} (${s.id})` : s.id}
                </option>
              ))}
            </select>
            {sessions.length === 0 ? <span className="mt-1 block text-xs text-slate-500">No session can hold a token: add one with trust internal-session first (a proposal or the seed).</span> : null}
          </label>
        ) : null}
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Scopes</legend>
          <div className="space-y-1">
            {allowed.map((s) => (
              <div key={s} className="flex items-start gap-2 text-sm">
                <input
                  id={`${scopeId}-${s}`}
                  type="checkbox"
                  className="mt-0.5"
                  checked={chosen.includes(s)}
                  onChange={(e) => setChosen((c) => (e.target.checked ? [...c, s] : c.filter((x) => x !== s)))}
                />
                <label htmlFor={`${scopeId}-${s}`}>
                  <Mono>{s}</Mono> <span className="text-xs text-slate-500">{SCOPE_HELP[s] ?? ''}</span>
                </label>
              </div>
            ))}
          </div>
        </fieldset>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Lifetime (days, max {max})</span>
          <input type="number" className={inputClass} min={1} max={max} value={days} onChange={(e) => setDays(Math.max(1, Math.min(max, Number(e.target.value) || 1)))} required />
        </label>
        {message ? <p className="text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
        <button type="submit" className={buttonClass} disabled={busy || chosen.length === 0 || purpose.trim().length < 3 || (needsSession && !sessionId)}>
          Create
        </button>
      </form>
    </Card>
  );
}

export function TokenList({ tokens, scope }: { tokens: TokenView[]; scope: 'own' | 'any' }) {
  const tz = useTimeZone();
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  async function revoke(t: TokenView) {
    if (!confirm(`Revoke the token “${t.purpose}”? Anything using it stops at once.`)) return;
    setBusy(t.id);
    setMessage(null);
    try {
      const r = scope === 'own' ? await revokeOwnTokenAction(t.id) : await revokeAnyTokenAction(t.id);
      if (!r.ok) return setMessage(refusalText(r.error));
      if (!r.revoked) setMessage('That token was not found.');
      router.refresh();
    } finally {
      setBusy(null);
    }
  }

  if (tokens.length === 0) return <Empty>No tokens.</Empty>;
  const head = ['Status', 'Token', 'Purpose', 'Kind', 'Scopes', ...(scope === 'any' ? ['Owner'] : []), 'Created', 'Expires', 'Last used', ''];
  return (
    <>
      {message ? <p className="mb-2 text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
      <Table head={head}>
        {tokens.map((t) => (
          <tr key={t.id}>
            <Td>
              <StatusBadge status={t.status} />
            </Td>
            <Td>
              <Mono>{t.start}</Mono>
            </Td>
            <Td>{t.purpose}</Td>
            <Td>
              <Badge tone={t.kind === 'personal' ? 'blue' : t.kind === 'agent' ? 'violet' : 'amber'}>{t.kind}</Badge>
              {t.sessionId ? (
                <div className="mt-1 text-xs">
                  <Mono>{t.sessionId}</Mono>
                </div>
              ) : null}
            </Td>
            <Td>
              <div className="flex flex-wrap gap-1">
                {t.scopes.map((s) => (
                  <Badge key={s}>{s}</Badge>
                ))}
              </div>
            </Td>
            {scope === 'any' ? (
              <Td>
                <Mono>{t.ownerId}</Mono>
              </Td>
            ) : null}
            <Td className="whitespace-nowrap text-xs">{fmtTime(t.createdAt, tz)}</Td>
            <Td className="whitespace-nowrap text-xs">{fmtTime(t.expiresAt, tz)}</Td>
            <Td className="whitespace-nowrap text-xs">{fmtTime(t.lastUsedAt, tz)}</Td>
            <Td>
              {t.status === 'active' ? (
                <button type="button" className={secondaryButtonClass} onClick={() => revoke(t)} disabled={busy === t.id}>
                  Revoke
                </button>
              ) : null}
            </Td>
          </tr>
        ))}
      </Table>
    </>
  );
}

const CONFIRM = 'REVOKE ALL AGENT TOKENS';

export function KillSwitch({ activeAgents }: { activeAgents: number }) {
  const runCritical = useCritical();
  const router = useRouter();
  const [typed, setTyped] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function fire(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await runCritical(() => killSwitchAction(typed));
      if (!r.ok) return setMessage(refusalText(r.error));
      setMessage(`${r.count} agent, loop and session token(s) revoked.`);
      setTyped('');
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-xl border border-rose-300 bg-rose-50 p-5 dark:border-rose-500/30 dark:bg-rose-500/10">
      <h2 className="text-sm font-semibold uppercase tracking-wide text-rose-800 dark:text-rose-300">Kill switch</h2>
      <p className="mt-1 text-sm text-rose-900 dark:text-rose-200">
        Revokes every agent, loop and session token at once ({activeAgents} active now): agents on the panel&rsquo;s API, Ottis&rsquo;s loop and the Claude sessions on the tools service all stop at their next call. Personal tokens are not touched. Needs a fresh authenticator code.
      </p>
      <form onSubmit={fire} className="mt-3 flex flex-wrap items-end gap-2">
        <label className="text-sm">
          <span className="mb-1 block">
            Type <Mono>{CONFIRM}</Mono>
          </span>
          <input className={inputClass} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </label>
        <button type="submit" className={dangerButtonClass} disabled={busy || typed !== CONFIRM}>
          Revoke all agent, loop and session tokens
        </button>
      </form>
      {message ? <p className="mt-2 text-sm text-rose-900 dark:text-rose-200">{message}</p> : null}
    </section>
  );
}
