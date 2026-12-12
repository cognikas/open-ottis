import { redirect } from 'next/navigation';
import { requirePage } from '../../lib/server/guard.ts';
import { EnrollFlow } from '../../components/EnrollFlow.tsx';

// TOTP is required for every role and set up at first sign-in.
export default async function EnrollPage() {
  const viewer = await requirePage(null, { allowUnenrolled: true });
  if (viewer.twoFactorEnabled) redirect('/');
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-lg">
        <h1 className="text-2xl font-semibold tracking-tight">Set up your authenticator</h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          Ottis manager needs a TOTP code at every sign-in and before critical actions. Use any authenticator app.
        </p>
        <div className="mt-6 rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <EnrollFlow />
        </div>
      </div>
    </main>
  );
}
