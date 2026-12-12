import Link from 'next/link';
import { carlosSetupMissing } from '../../lib/server/carlos-guard.ts';

export default async function DeniedPage({ searchParams }: { searchParams: Promise<{ why?: string | string[] }> }) {
  // A superadmin sent here from the owner pages with no user carrying the mark is told so (checked
  // again here, never taken from the address alone).
  const noCarlos = (await searchParams).why === 'no-carlos' && (await carlosSetupMissing());
  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-8 text-center">
      <h1 className="text-xl font-semibold">Not allowed</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">Your role does not include this page. The attempt was recorded.</p>
      {noCarlos ? (
        <p className="text-sm text-slate-600 dark:text-slate-400">
          The Carlos user is not set up yet: run the bootstrap&apos;s <code>--carlos</code> step on the host.
        </p>
      ) : null}
      <Link href="/" className="text-sm text-sky-700 underline dark:text-sky-400">
        Back to the overview
      </Link>
    </main>
  );
}
