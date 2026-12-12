'use client';

import './globals.css';

export default function GlobalError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <html lang="en">
      <body>
        <main className="mx-auto flex min-h-screen max-w-md flex-col items-center justify-center gap-4 p-8 text-center">
          <h1 className="text-xl font-semibold">Unavailable</h1>
          <p className="text-sm text-slate-600 dark:text-slate-400">The panel cannot show this right now.</p>
          <button type="button" onClick={() => retry()} className="rounded-lg bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500">
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
