'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { finishEnrollAction, startEnrollAction } from '../app/actions/enroll.ts';
import { refusalText } from '../lib/ui/format.ts';
import { buttonClass, inputClass } from './ui.tsx';

const LOCKED = 'Too many failed attempts: every session of yours was ended. Sign in again later.';

export function EnrollFlow() {
  const router = useRouter();
  const [password, setPassword] = useState('');
  const [secret, setSecret] = useState<{ secret: string; uri: string; backupCodes: string[] } | null>(null);
  const [code, setCode] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  function locked() {
    setMessage(LOCKED);
    setTimeout(() => router.replace('/login'), 2000);
  }

  async function start(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await startEnrollAction(password);
      setPassword('');
      if (!r.ok) return setMessage(r.error === 'conflict' ? 'Your authenticator is already set up.' : refusalText(r.error));
      if (r.outcome === 'locked') return locked();
      if (r.outcome !== 'ok' || !r.secret || !r.uri) return setMessage('That password was not accepted.');
      setSecret({ secret: r.secret, uri: r.uri, backupCodes: r.backupCodes });
    } finally {
      setBusy(false);
    }
  }

  async function finish(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await finishEnrollAction(code);
      if (!r.ok) return setMessage(refusalText(r.error));
      if (r.outcome === 'locked') return locked();
      if (r.outcome !== 'ok') return setMessage('That code was not accepted. Check the time on your phone.');
      router.replace('/');
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  if (!secret) {
    return (
      <form onSubmit={start} className="space-y-4">
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Confirm your password</span>
          <input type="password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={128} required autoFocus />
        </label>
        {message ? <p className="text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
        <button type="submit" className={buttonClass} disabled={busy || password.length === 0}>
          Continue
        </button>
      </form>
    );
  }

  const grouped = secret.secret.replace(/=+$/, '').match(/.{1,4}/g)?.join(' ') ?? secret.secret;
  return (
    <form onSubmit={finish} className="space-y-5">
      <div>
        <p className="text-sm font-medium">1. Add this key to your authenticator (type it in, time-based, 6 digits, 30 s)</p>
        <p className="mt-2 select-all break-all rounded-lg bg-slate-100 p-3 font-mono text-sm tracking-wider dark:bg-slate-800">{grouped}</p>
        <details className="mt-2 text-xs text-slate-500 dark:text-slate-400">
          <summary className="cursor-pointer">Or paste the otpauth link</summary>
          <p className="mt-1 select-all break-all font-mono">{secret.uri}</p>
        </details>
      </div>
      <div>
        <p className="text-sm font-medium">2. Keep these backup codes somewhere safe (shown once; each works once)</p>
        <ul className="mt-2 grid grid-cols-2 gap-1 rounded-lg bg-slate-100 p-3 font-mono text-sm dark:bg-slate-800">
          {secret.backupCodes.map((c) => (
            <li key={c} className="select-all">
              {c}
            </li>
          ))}
        </ul>
      </div>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">3. Enter the code your authenticator shows</span>
        <input
          className={`${inputClass} font-mono tracking-widest`}
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          inputMode="numeric"
          autoComplete="one-time-code"
          required
        />
      </label>
      {message ? <p className="text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
      <button type="submit" className={buttonClass} disabled={busy || code.length !== 6}>
        Finish
      </button>
    </form>
  );
}
