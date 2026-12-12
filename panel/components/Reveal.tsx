'use client';

// Reveal one masked value (superadmin, fresh TOTP): one visible at a time, hides after 30 seconds.
import { useEffect, useState } from 'react';
import { revealAction } from '../app/actions/reveal.ts';
import { refusalText } from '../lib/ui/format.ts';
import { useCritical } from './StepUp.tsx';

type Field = 'phones' | 'waIds' | 'ottis.phone' | 'ottis.waIds';
const EVENT = 'ottis-reveal';
const HIDE_AFTER_MS = 30_000;

export function Reveal({ id, field, index, masked }: { id: string; field: Field; index: number; masked: string }) {
  const runCritical = useCritical();
  const [value, setValue] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = `${id}|${field}|${index}`;

  useEffect(() => {
    const other = (e: Event) => {
      if ((e as CustomEvent<string>).detail !== key) setValue(null);
    };
    window.addEventListener(EVENT, other);
    return () => window.removeEventListener(EVENT, other);
  }, [key]);

  useEffect(() => {
    if (value === null) return;
    const t = setTimeout(() => setValue(null), HIDE_AFTER_MS);
    return () => clearTimeout(t);
  }, [value]);

  async function reveal() {
    setBusy(true);
    setNote(null);
    try {
      const r = await runCritical(() => revealAction({ id, field, index }));
      if (!r.ok) return setNote(refusalText(r.error));
      if (r.value === null) return setNote('Nothing to reveal.');
      window.dispatchEvent(new CustomEvent(EVENT, { detail: key }));
      setValue(r.value);
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex items-center gap-2">
      <span className="font-mono text-xs">{value ?? masked}</span>
      {value === null ? (
        <button type="button" onClick={reveal} disabled={busy} className="text-xs text-sky-700 underline hover:no-underline disabled:opacity-50 dark:text-sky-400">
          Reveal
        </button>
      ) : (
        <button type="button" onClick={() => setValue(null)} className="text-xs text-slate-500 underline hover:no-underline">
          Hide
        </button>
      )}
      {note ? <span className="text-xs text-rose-600 dark:text-rose-400">{note}</span> : null}
    </span>
  );
}
