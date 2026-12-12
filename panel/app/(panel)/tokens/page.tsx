import { KILL_SWITCH_KINDS } from 'ottis/auth/tokens';
import type { TokenKind } from 'ottis/auth/tokens';
import { KIND_SCOPES, roleHas } from '../../../lib/server/access.ts';
import { TOKEN_KINDS } from '../../../lib/server/auth-options.ts';
import { auth } from '../../../lib/server/auth-next.ts';
import { liveDb } from '../../../lib/server/db.ts';
import { requirePage } from '../../../lib/server/guard.ts';
import { bindableSessions, listTokens } from '../../../lib/server/token-service.ts';
import { expiringLoopViews } from '../../../lib/server/tokens.ts';
import { TokenCreate, TokenList, KillSwitch } from '../../../components/Tokens.tsx';
import { PageHeader } from '../../../components/ui.tsx';

export default async function TokensPage() {
  const viewer = await requirePage('tokens:own');
  const db = await liveDb();
  const own = await listTokens(auth(), viewer.userId);
  const superadmin = roleHas(viewer.role, 'tokens:revoke-any');
  const all = superadmin ? await listTokens(auth(), null) : [];
  // Loop and session tokens are a superadmin's alone (their tools:* scopes are in no other role).
  const toolsKinds = roleHas(viewer.role, 'tools:loop');
  const kinds: TokenKind[] = toolsKinds ? ['personal', 'agent', 'loop', 'session'] : ['personal', 'agent'];
  const sessions = toolsKinds ? await bindableSessions(db) : [];
  const limit = (k: TokenKind) => ({ defaultDays: TOKEN_KINDS[k].defaultDays, maxDays: TOKEN_KINDS[k].maxDays, perMinute: TOKEN_KINDS[k].perMinute });
  const expiring = expiringLoopViews(all);
  return (
    <>
      <PageHeader title="Tokens">
        A token works only within its kind and its owner&rsquo;s role, checked at creation and at every use; one purpose per token, no wildcard scopes. The key is shown once and only its hash is stored. Creating one needs a fresh authenticator code.
      </PageHeader>
      {expiring.map((e) => (
        <p key={e.id} className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200">
          The loop token &ldquo;{e.purpose}&rdquo; expires in {e.daysLeft} day(s). Rotate it by hand, in this order: revoke it, create a new loop token (only one can be active), update the loop&rsquo;s secret, restart the loop. The loop is down from the revoke until the restart; events wait in Mongo meanwhile, so none are lost.
        </p>
      ))}
      <div className="grid gap-6 xl:grid-cols-3">
        <div className="xl:col-span-1">
          <TokenCreate
            kinds={kinds}
            scopes={Object.fromEntries(kinds.map((k) => [k, [...KIND_SCOPES[k]]]))}
            limits={Object.fromEntries(kinds.map((k) => [k, limit(k)]))}
            sessions={sessions}
          />
        </div>
        <div className="space-y-6 xl:col-span-2">
          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">Your tokens</h2>
            <TokenList tokens={own} scope="own" />
          </section>
          {superadmin ? (
            <>
              <section>
                <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">All tokens</h2>
                <TokenList tokens={all} scope="any" />
              </section>
              {roleHas(viewer.role, 'tokens:kill-switch') ? (
                <KillSwitch activeAgents={all.filter((t) => (KILL_SWITCH_KINDS as readonly string[]).includes(t.kind) && t.status === 'active').length} />
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </>
  );
}
