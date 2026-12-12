'use client';

// Fail closed: a page that cannot load shows only "unavailable".
export default function PanelError({ retry }: { error: unknown; retry: () => void }) {
  return (
    <div className="mx-auto mt-16 max-w-md rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
      <h1 className="text-lg font-semibold">Unavailable</h1>
      <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">
        The database or the policy could not be read. Nothing partial or stale is shown.
      </p>
      <button type="button" onClick={() => retry()} className="mt-4 rounded-lg bg-sky-600 px-3 py-2 text-sm font-medium text-white hover:bg-sky-500">
        Try again
      </button>
    </div>
  );
}
