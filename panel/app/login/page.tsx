import { LoginForm } from '../../components/LoginForm.tsx';

export default function LoginPage() {
  return (
    <main className="flex min-h-screen items-center justify-center p-6">
      <div className="w-full max-w-sm">
        <h1 className="text-center text-2xl font-semibold tracking-tight">Ottis manager</h1>
        <p className="mt-1 text-center text-sm text-slate-500 dark:text-slate-400">Sign in to view the policy</p>
        <div className="mt-8 rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <LoginForm />
        </div>
      </div>
    </main>
  );
}
