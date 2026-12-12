'use client';

// Critical actions need a TOTP from the last 10 minutes: runCritical() calls an action; on
// 'step-up' it asks for a code, records it, and calls the action again.
import { useRouter } from 'next/navigation';
import { createContext, useCallback, useContext, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { stepUpAction } from '../app/actions/session.ts';
import { buttonClass, inputClass, secondaryButtonClass } from './ui.tsx';

type Result = { ok: true } | { ok: false; error: string };
type RunCritical = <R extends Result>(fn: () => Promise<R>) => Promise<R>;

const Ctx = createContext<RunCritical | null>(null);

export function useCritical(): RunCritical {
  const run = useContext(Ctx);
  if (!run) throw new Error('useCritical outside StepUpProvider');
  return run;
}

export function StepUpProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef<((ok: boolean) => void) | null>(null);

  const ask = useCallback(
    () =>
      new Promise<boolean>((resolve) => {
        pending.current = resolve;
        setCode('');
        setMessage(null);
        setOpen(true);
      }),
    [],
  );

  const runCritical = useCallback<RunCritical>(
    async (fn) => {
      const first = await fn();
      if (first.ok || first.error !== 'step-up') return first;
      if (!(await ask())) return first;
      return fn();
    },
    [ask],
  );

  function finish(ok: boolean) {
    setOpen(false);
    const resolve = pending.current;
    pending.current = null;
    resolve?.(ok);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await stepUpAction(code);
      if (!r.ok) {
        if (r.error === 'signed-out') return router.replace('/login');
        setMessage(r.error === 'invalid' ? 'Enter the 6-digit code.' : 'Unavailable right now.');
        return;
      }
      if (r.outcome === 'ok') return finish(true);
      if (r.outcome === 'locked') {
        setMessage('Too many wrong codes: every session of yours was ended.');
        setTimeout(() => router.replace('/login'), 1500);
        return;
      }
      // A code is used once.
      setMessage(r.outcome === 'reused' ? 'That code was already used. Wait for the next one.' : 'That code was not accepted.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Ctx.Provider value={runCritical}>
      {children}
      {open ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4" role="dialog" aria-modal="true" aria-labelledby="stepup-title">
          <form onSubmit={submit} className="w-full max-w-sm rounded-xl border border-slate-200 bg-white p-6 shadow-xl dark:border-slate-700 dark:bg-slate-900">
            <h2 id="stepup-title" className="text-lg font-semibold">
              Confirm with your authenticator
            </h2>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">This action needs a code from the last 10 minutes.</p>
            <label className="mt-4 block text-sm font-medium" htmlFor="stepup-code">
              6-digit code
            </label>
            <input
              id="stepup-code"
              className={`${inputClass} mt-1 font-mono tracking-widest`}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              maxLength={6}
              required
              autoFocus
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            />
            {message ? <p className="mt-2 text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
            <div className="mt-5 flex justify-end gap-2">
              <button type="button" className={secondaryButtonClass} onClick={() => finish(false)} disabled={busy}>
                Cancel
              </button>
              <button type="submit" className={buttonClass} disabled={busy || code.length !== 6}>
                Confirm
              </button>
            </div>
          </form>
        </div>
      ) : null}
    </Ctx.Provider>
  );
}
