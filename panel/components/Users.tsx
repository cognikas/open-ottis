'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { createUserAction, resetTwoFactorAction, revokeSessionsAction, setBannedAction, setRoleAction } from '../app/actions/users.ts';
import type { UserResult } from '../app/actions/users.ts';
import type { UserView } from '../lib/server/users.ts';
import { fmtDate, refusalText } from '../lib/ui/format.ts';
import { useTimeZone } from './TimeZone.tsx';
import { useCritical } from './StepUp.tsx';
import { Badge, Card, Mono, Table, Td, buttonClass, inputClass, secondaryButtonClass } from './ui.tsx';

const CHANGE_TEXT: Record<string, string> = {
  ok: 'Done.',
  self: 'You cannot do that to your own account here.',
  'last-superadmin': 'That would leave no active superadmin.',
  'not-found': 'That user was not found.',
  exists: 'A user with that email already exists.',
  // The owner user is managed only from the host (the bootstrap CLI).
  carlos: 'The Carlos user is not changed here; a lost authenticator of his is reset from the host (bootstrap --carlos-reset).',
};

function useUserAction() {
  const runCritical = useCritical();
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run(fn: () => Promise<UserResult>): Promise<boolean> {
    setBusy(true);
    setMessage(null);
    try {
      const r = await runCritical(fn);
      if (!r.ok) {
        setMessage(refusalText(r.error));
        return false;
      }
      setMessage(CHANGE_TEXT[r.change] ?? 'Done.');
      router.refresh();
      return r.change === 'ok';
    } finally {
      setBusy(false);
    }
  }
  return { run, message, busy };
}

export function UserTable({ users, self }: { users: UserView[]; self: string }) {
  const tz = useTimeZone();
  const { run, message, busy } = useUserAction();
  return (
    <>
      {message ? <p className="mb-3 text-sm text-slate-700 dark:text-slate-300">{message}</p> : null}
      <Table head={['User', 'Role', 'State', 'Since', 'Actions']}>
        {users.map((u) => {
          const me = u.id === self;
          return (
            <tr key={u.id}>
              <Td>
                <p className="font-medium">
                  {u.name} {me ? <Badge tone="blue">you</Badge> : null}
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">{u.email}</p>
                <Mono>{u.id}</Mono>
              </Td>
              <Td>
                <Badge tone={u.role === 'superadmin' ? 'violet' : 'blue'}>{u.role}</Badge>
              </Td>
              <Td>
                <div className="flex flex-wrap gap-1">
                  {u.banned ? <Badge tone="red">banned</Badge> : <Badge tone="green">active</Badge>}
                  {u.twoFactorEnabled ? <Badge tone="green">TOTP</Badge> : <Badge tone="amber">no TOTP yet</Badge>}
                </div>
              </Td>
              <Td className="text-xs">{fmtDate(u.createdAt, tz)}</Td>
              <Td>
                {me ? (
                  <span className="text-xs text-slate-400">—</span>
                ) : (
                  <div className="flex flex-wrap gap-1">
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={busy}
                      onClick={() => run(() => setRoleAction({ userId: u.id, role: u.role === 'superadmin' ? 'admin' : 'superadmin' }))}
                    >
                      {u.role === 'superadmin' ? 'Make admin' : 'Make superadmin'}
                    </button>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={busy}
                      onClick={() => (u.banned || confirm(`Ban ${u.email}? Their sessions end and their tokens stop.`)) && run(() => setBannedAction(u.id, !u.banned))}
                    >
                      {u.banned ? 'Unban' : 'Ban'}
                    </button>
                    <button type="button" className={secondaryButtonClass} disabled={busy} onClick={() => run(() => revokeSessionsAction(u.id))}>
                      End sessions
                    </button>
                    <button
                      type="button"
                      className={secondaryButtonClass}
                      disabled={busy}
                      onClick={() => confirm(`Reset TOTP for ${u.email}? They enroll again at their next sign-in.`) && run(() => resetTwoFactorAction(u.id))}
                    >
                      Reset TOTP
                    </button>
                  </div>
                )}
              </Td>
            </tr>
          );
        })}
      </Table>
    </>
  );
}

export function CreateUser() {
  const { run, message, busy } = useUserAction();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'admin' | 'superadmin'>('admin');
  const [password, setPassword] = useState('');

  async function submit(e: FormEvent) {
    e.preventDefault();
    const ok = await run(() => createUserAction({ name: name.trim(), email: email.trim(), role, password }));
    if (ok) {
      setName('');
      setEmail('');
      setPassword('');
    }
  }

  return (
    <Card title="Add a user">
      <form onSubmit={submit} className="space-y-3">
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Name</span>
          <input className={inputClass} value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Email</span>
          <input type="email" className={inputClass} value={email} onChange={(e) => setEmail(e.target.value)} maxLength={254} required autoComplete="off" />
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">Role</span>
          <select className={inputClass} value={role} onChange={(e) => setRole(e.target.value === 'superadmin' ? 'superadmin' : 'admin')}>
            <option value="admin">admin</option>
            <option value="superadmin">superadmin</option>
          </select>
        </label>
        <label className="block text-sm">
          <span className="mb-1 block font-medium">First password (14 characters or more)</span>
          <input type="password" className={inputClass} value={password} onChange={(e) => setPassword(e.target.value)} minLength={14} maxLength={128} required autoComplete="new-password" />
        </label>
        <p className="text-xs text-slate-500 dark:text-slate-400">They must set up TOTP at their first sign-in.</p>
        {message ? <p className="text-sm text-slate-700 dark:text-slate-300">{message}</p> : null}
        <button type="submit" className={buttonClass} disabled={busy || password.length < 14}>
          Add user
        </button>
      </form>
    </Card>
  );
}
