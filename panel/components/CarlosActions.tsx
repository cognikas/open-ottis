'use client';

// The owner's controls (docs/phase-2b.md §7): approval decision, talk composer, presence ping, Stop switch.
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { approveToolAction, postTalkAction, presencePingAction, rejectToolAction } from '../app/actions/carlos.ts';
import { setStopSwitchAction } from '../app/actions/stop-switch.ts';
import { refusalText } from '../lib/ui/format.ts';
import { useCritical } from './StepUp.tsx';
import { buttonClass, dangerButtonClass, inputClass, secondaryButtonClass } from './ui.tsx';

/** Kept in step with lib/server/presence.ts (PRESENCE_PING_MS). */
const PING_MS = 60_000;

/** What counts as using the page since the last ping: a pointer, a key, focus, a scroll. */
const USE_EVENTS = ['pointerdown', 'keydown', 'focus', 'scroll'] as const;

/**
 * Presence ping every minute while the page is open and visible, only if it was used since the last
 * one. If `refreshMs`, the page's data reloads while visible.
 */
export function LivePage({ refreshMs }: { refreshMs?: number }) {
  const router = useRouter();
  useEffect(() => {
    const visible = () => document.visibilityState === 'visible';
    let used = visible() && document.hasFocus();
    const onUse = () => {
      used = true;
    };
    const ping = () => {
      if (!visible() || !used) return;
      used = false;
      void presencePingAction().catch(() => undefined);
    };
    ping();
    const pinger = setInterval(ping, PING_MS);
    const refresher = refreshMs ? setInterval(() => visible() && router.refresh(), refreshMs) : null;
    const onShow = () => {
      if (visible()) router.refresh();
    };
    for (const e of USE_EVENTS) window.addEventListener(e, onUse, { passive: true, capture: true });
    document.addEventListener('visibilitychange', onShow);
    return () => {
      clearInterval(pinger);
      if (refresher) clearInterval(refresher);
      for (const e of USE_EVENTS) window.removeEventListener(e, onUse, { capture: true });
      document.removeEventListener('visibilitychange', onShow);
    };
  }, [router, refreshMs]);
  return null;
}

type Approved = Awaited<ReturnType<typeof approveToolAction>>;

function approvedText(r: Approved): string {
  if (!r.ok) return refusalText(r.error);
  switch (r.status) {
    case 'approved':
      return r.running
        ? 'Approved; Ottis will run it within a minute, once. This page shows it as used when it has.'
        : 'Approved, but Ottis was stopped meanwhile: it is not run while the Stop switch is off. Approvals run only within 15 minutes, so approve again with a new code once Ottis runs.';
    case 'stopped':
      return 'Ottis is stopped: nothing is approved while the Stop switch is off, and no code was used. Approve once Ottis runs again.';
    case 'waiting':
      return 'Already approved; Ottis will run it within a minute. No code was used.';
    case 'code-invalid':
      return 'That code was not accepted. Nothing was done.';
    case 'code-reused':
      return 'That code was already used. Wait for the next one. Nothing was done.';
    case 'locked':
      return 'Too many wrong codes: your sessions were ended.';
    case 'expired':
      return 'This approval is more than 24 hours old: it expired. Nothing was done.';
    case 'not-open':
      return 'It can no longer be approved (already used, rejected or expired).';
    default:
      return 'Not found.';
  }
}

/**
 * Approve (a code entered for this approval, used once) or reject. `pending`: approve or reject;
 * `again`: approved but not run within 15 minutes; `waiting`: approved, awaiting Ottis, reject only.
 */
export function ApprovalDecision({ id, mode }: { id: string; mode: 'pending' | 'again' | 'waiting' }) {
  const router = useRouter();
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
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
  const approve = () =>
    run(async () => {
      if (!confirm('Approve this, exactly as shown? Ottis then sends it as you.')) return 'Not approved.';
      const entered = code;
      setCode('');
      return approvedText(await approveToolAction({ id, code: entered }));
    });
  const reject = () =>
    run(async () => {
      if (!confirm('Reject this? Nothing is sent.')) return 'Not rejected.';
      const r = await rejectToolAction(id);
      if (!r.ok) return refusalText(r.error);
      return r.status === 'rejected' ? 'Rejected. Nothing is sent.' : r.status === 'not-open' ? 'It can no longer be rejected.' : 'Not found.';
    });

  const again = mode === 'again';
  return (
    <div>
      {mode === 'waiting' ? (
        <p className="mb-3 text-sm text-slate-600 dark:text-slate-400">Approved; Ottis will run it within a minute. You can still reject it until then.</p>
      ) : (
        <label className="mb-3 block text-sm">
          <span className="mb-1 block text-slate-600 dark:text-slate-400">
            {again
              ? 'Approved earlier but not run within 15 minutes. Approve again with a new authenticator code, or reject.'
              : 'Approving lets Ottis send exactly this, once, within 15 minutes. Enter an authenticator code for this approval (each code works once).'}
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
      )}
      <div className="flex flex-wrap gap-2">
        {mode === 'waiting' ? null : (
          <button type="button" className={buttonClass} onClick={approve} disabled={busy || !codeReady}>
            {again ? 'Approve again' : 'Approve'}
          </button>
        )}
        <button type="button" className={dangerButtonClass} onClick={reject} disabled={busy}>
          Reject
        </button>
      </div>
      {message ? (
        <p className="mt-3 text-sm" role="status">
          {message}
        </p>
      ) : null}
    </div>
  );
}

const MAX = 4000;

/** The talk composer: one line to Ottis (a step-up from the last 10 minutes). Enter sends; Shift+Enter is a new line. */
export function TalkComposer() {
  const router = useRouter();
  const runCritical = useCritical();
  const [text, setText] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = text.trim() !== '' && text.length <= MAX;

  async function send(e?: FormEvent) {
    e?.preventDefault();
    if (!ready || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await runCritical(() => postTalkAction(text));
      if (!r.ok) return setMessage(r.error === 'invalid' ? 'That line was not accepted (empty, too long, or holding a control character).' : refusalText(r.error));
      setText('');
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={send} className="space-y-2">
      <label className="block text-sm">
        <span className="sr-only">Message to Ottis</span>
        <textarea
          className={`${inputClass} min-h-24`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) void send(e as unknown as FormEvent);
          }}
          maxLength={MAX}
          placeholder="Write to Ottis…"
          disabled={busy}
        />
      </label>
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-slate-500">
          {text.length}/{MAX} · Enter sends, Shift+Enter is a new line
        </span>
        <button type="submit" className={buttonClass} disabled={busy || !ready}>
          Send
        </button>
      </div>
      {message ? (
        <p className="text-sm text-rose-700 dark:text-rose-300" role="alert">
          {message}
        </p>
      ) : null}
    </form>
  );
}

/**
 * The Stop switch: confirm, then a step-up. Off: any superadmin. On again: the owner only (`canStart`).
 */
export function StopSwitchControl({ running, present, canStart }: { running: boolean; present: boolean; canStart: boolean }) {
  const router = useRouter();
  const runCritical = useCritical();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function set(next: boolean) {
    const ask = next
      ? 'Let Ottis run again? Its sends and relays go out again under the rules.'
      : 'Stop Ottis? Every send of its own and every relay is held; events are still logged.';
    if (!confirm(ask)) return;
    setBusy(true);
    setMessage(null);
    try {
      const r = await runCritical(() => setStopSwitchAction(next));
      if (!r.ok) return setMessage(refusalText(r.error));
      setMessage(r.status === 'missing' ? 'The state document is missing: nothing was written. Ottis reads as stopped until it is restored.' : next ? 'Ottis is running.' : 'Ottis is stopped.');
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      {running ? (
        <button type="button" className={dangerButtonClass} onClick={() => set(false)} disabled={busy || !present}>
          Stop Ottis
        </button>
      ) : canStart ? (
        <button type="button" className={secondaryButtonClass} onClick={() => set(true)} disabled={busy || !present}>
          Let Ottis run
        </button>
      ) : (
        <p className="text-sm text-slate-600 dark:text-slate-400">Only the Carlos user can let Ottis run again.</p>
      )}
      {message ? (
        <p className="text-sm" role="status">
          {message}
        </p>
      ) : null}
    </div>
  );
}
