// The token API, /api/v1 (docs/phase-2.md §4); logic in lib/server/api-v1.ts. No cookies reach here.
import { audit } from '../../../../lib/server/audit.ts';
import { auth } from '../../../../lib/server/auth-next.ts';
import { db, liveDb } from '../../../../lib/server/db.ts';
import { handleApi } from '../../../../lib/server/api-v1.ts';
import type { ApiDeps } from '../../../../lib/server/api-v1.ts';
import { proposalDigestKey } from '../../../../lib/server/policy-writer.ts';
import { checkTokenUse } from '../../../../lib/server/token-service.ts';

export const dynamic = 'force-dynamic';

// Refused calls are audited, at most 30 a minute (a flood is not written to the database).
const KEY = Symbol.for('ottis.panel.api-denials');
const denials = ((globalThis as Record<symbol, unknown>)[KEY] ??= { minute: 0, count: 0 }) as { minute: number; count: number };

const deps: ApiDeps = {
  db: liveDb,
  checkToken: async (raw, scope) => checkTokenUse(auth(), await liveDb(), raw, scope),
  digestKey: () => proposalDigestKey(),
  onDenied(e) {
    const minute = Math.floor(Date.now() / 60_000);
    if (minute !== denials.minute) {
      denials.minute = minute;
      denials.count = 0;
    }
    if (denials.count >= 30) return;
    denials.count += 1;
    void audit(db(), { type: 'access.denied', outcome: 'denied', meta: { what: 'api:v1', scope: e.scope, why: e.reason } });
  },
};

export async function GET(request: Request): Promise<Response> {
  return handleApi(request, deps);
}

export async function POST(request: Request): Promise<Response> {
  return handleApi(request, deps);
}
