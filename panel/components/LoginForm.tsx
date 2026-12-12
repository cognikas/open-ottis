'use client';

// Sign-in: password, then the TOTP (or a backup code). Errors are generic on purpose.
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { buttonClass, inputClass } from './ui.tsx';

async function post(path: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`/api/auth${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    credentials: 'same-origin',
    cache: 'no-store',
  });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, json };
}

function failure(status: number): string {
  if (status === 429) return 'Too many attempts, wait and try again.';
  if (status >= 500) return 'Unavailable right now. Try again later.';
  return 'Sign-in failed. Check what you typed.';
}

export function LoginForm() {
  const router = useRouter();
  const [step, setStep] = useState<'password' | 'code'>('password');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [backup, setBackup] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function signIn(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await post('/sign-in/email', { email: email.trim(), password });
      if (r.status !== 200) return setMessage(failure(r.status));
      setPassword('');
      if (r.json !== null && typeof r.json === 'object' && (r.json as { twoFactorRedirect?: unknown }).twoFactorRedirect === true) {
        setStep('code');
        return;
      }
      router.replace('/');
      router.refresh();
    } catch {
      setMessage(failure(500));
    } finally {
      setBusy(false);
    }
  }

  async function verify(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setMessage(null);
    try {
      const r = await post(backup ? '/two-factor/verify-backup-code' : '/two-factor/verify-totp', { code: code.trim() });
      if (r.status !== 200) {
        if (r.status === 401 && r.json !== null && typeof r.json === 'object' && /cookie/i.test(String((r.json as { code?: unknown }).code ?? ''))) {
          setStep('password');
          setCode('');
          return setMessage('That sign-in took too long. Start again.');
        }
        return setMessage(failure(r.status));
      }
      router.replace('/');
      router.refresh();
    } catch {
      setMessage(failure(500));
    } finally {
      setBusy(false);
    }
  }

  if (step === 'code') {
    return (
      <form onSubmit={verify} className="space-y-4">
        <label className="block text-sm">
          <span className="mb-1 block font-medium">{backup ? 'Backup code' : 'Authenticator code'}</span>
          <input
            className={`${inputClass} font-mono tracking-widest`}
            value={code}
            onChange={(e) => setCode(backup ? e.target.value.slice(0, 32) : e.target.value.replace(/\D/g, '').slice(0, 6))}
            inputMode={backup ? 'text' : 'numeric'}
            autoComplete="one-time-code"
            autoFocus
            required
          />
        </label>
        {message ? <p className="text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
        <button type="submit" className={`${buttonClass} w-full`} disabled={busy || (!backup && code.length !== 6) || code.length === 0}>
          Verify
        </button>
        <button
          type="button"
          className="w-full text-center text-xs text-slate-500 underline"
          onClick={() => {
            setBackup((b) => !b);
            setCode('');
            setMessage(null);
          }}
        >
          {backup ? 'Use the authenticator app instead' : 'Use a backup code instead'}
        </button>
      </form>
    );
  }

  return (
    <form onSubmit={signIn} className="space-y-4">
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Email</span>
        <input type="email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" maxLength={254} required autoFocus />
      </label>
      <label className="block text-sm">
        <span className="mb-1 block font-medium">Password</span>
        <input type="password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" maxLength={128} required />
      </label>
      {message ? <p className="text-sm text-rose-600 dark:text-rose-400">{message}</p> : null}
      <button type="submit" className={`${buttonClass} w-full`} disabled={busy}>
        Sign in
      </button>
    </form>
  );
}
