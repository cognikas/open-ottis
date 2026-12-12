'use client';

// Sidebar links (the server decides which the viewer may see) and the sign-out buttons.
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import { signOutEverywhereAction } from '../app/actions/session.ts';

export interface NavItem {
  href: string;
  label: string;
}

export function NavLinks({ items }: { items: NavItem[] }) {
  const path = usePathname();
  return (
    <nav className="flex flex-col gap-0.5">
      {items.map((item) => {
        const active = item.href === '/' ? path === '/' : path === item.href || path.startsWith(`${item.href}/`);
        return (
          <Link
            key={item.href}
            href={item.href}
            className={`rounded-lg px-3 py-2 text-sm font-medium ${
              active
                ? 'bg-sky-100 text-sky-900 dark:bg-sky-500/15 dark:text-sky-200'
                : 'text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}

export function SignOutButtons({ canRevokeOwn }: { canRevokeOwn: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    try {
      await fetch('/api/auth/sign-out', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', credentials: 'same-origin' });
    } finally {
      router.replace('/login');
      router.refresh();
    }
  }

  async function everywhere() {
    if (!confirm('End every session of yours, on every device?')) return;
    setBusy(true);
    try {
      await signOutEverywhereAction();
    } finally {
      router.replace('/login');
      router.refresh();
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <button type="button" onClick={signOut} disabled={busy} className="rounded-lg px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-100 dark:text-slate-300 dark:hover:bg-slate-800">
        Sign out
      </button>
      {canRevokeOwn ? (
        <button type="button" onClick={everywhere} disabled={busy} className="rounded-lg px-3 py-2 text-left text-sm text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800">
          Sign out everywhere
        </button>
      ) : null}
    </div>
  );
}
