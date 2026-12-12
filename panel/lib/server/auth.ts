// The Better Auth instance (one per process and variant: the custom server's, and the Next
// bundle's with nextCookies). Audit, alerts and the per-account login backoff hook in here.
import { betterAuth } from 'better-auth';
import type { BetterAuthOptions } from 'better-auth';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import type { Db, MongoClient } from 'mongodb';
import { authOptions } from './auth-options.ts';
import { isRole, SESSION_TTL_MS } from './access.ts';
import { audit, subjectHash } from './audit.ts';
import { raiseAlert } from './alerts.ts';
import { CARLOS_FIELD, CarlosMarkRefused, markedUser, refuseCarlosMark, unmarkCarlos } from './carlos.ts';
import { COLLECTIONS } from './collections.ts';
import type { PanelConfig } from './config.ts';
import { claimApprovalCode } from './stepup.ts';

const BACKOFF_WINDOW_MS = 15 * 60 * 1000;
const BURST_WINDOW_MS = 5 * 60 * 1000;
const BURST_THRESHOLD = 5;

/**
 * The wait after `failures` failed logins in the last 15 minutes: none for 2, then 2 s doubling
 * to 15 minutes.
 */
export function loginBackoffMs(failures: number): number {
  if (!Number.isFinite(failures) || failures < 3) return 0;
  return Math.min(BACKOFF_WINDOW_MS, 1000 * 2 ** Math.min(failures - 2, 20));
}

const SIGN_IN = '/sign-in/email';
const TWO_FACTOR_SIGN_IN = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code']);

interface Deps {
  db: Db;
  client: MongoClient;
  config: Pick<PanelConfig, 'authSecret' | 'baseURL' | 'origins'>;
  extraPlugins?: BetterAuthOptions['plugins'];
}

function clientIp(headers: Headers | undefined): string | undefined {
  return headers?.get('x-ottis-client-ip') ?? undefined;
}

async function recentLoginFailures(db: Db, subject: string, now: number): Promise<{ count: number; last: number }> {
  const docs = await db
    .collection(COLLECTIONS.panel.audit)
    .find({ type: 'auth.login.failed', 'meta.subject': subject, at: { $gt: new Date(now - BACKOFF_WINDOW_MS) } }, { projection: { at: 1 } })
    .sort({ at: -1 })
    .limit(50)
    .toArray();
  return { count: docs.length, last: docs[0]?.at instanceof Date ? docs[0].at.getTime() : 0 };
}

async function failedBurst(db: Db, now: number): Promise<void> {
  const since = new Date(now - BURST_WINDOW_MS);
  const failures = await db.collection(COLLECTIONS.panel.audit).countDocuments({ type: 'auth.login.failed', at: { $gt: since } });
  if (failures < BURST_THRESHOLD) return;
  const already = await db.collection(COLLECTIONS.panel.alerts).countDocuments({ type: 'auth.failed-burst', at: { $gt: since } });
  if (already === 0) await raiseAlert(db, 'auth.failed-burst', { count: failures });
}

/**
 * Every user write through Better Auth refuses the owner mark (docs/phase-2b.md §7). A write
 * that leaves the marked user without two-factor takes the mark off (audited, critical alert);
 * deleting the user is refused. Enrolling again never restores the mark (only the CLI marks).
 */
export function carlosUserHooks(db: Db) {
  const refuse = async (data: unknown): Promise<void> => {
    try {
      refuseCarlosMark(data);
    } catch (err) {
      if (!(err instanceof CarlosMarkRefused)) throw err;
      await audit(db, { type: 'access.denied', outcome: 'denied', meta: { what: `user:${CARLOS_FIELD}` } });
      throw new APIError('FORBIDDEN', { message: 'Request refused.' });
    }
  };
  return {
    create: {
      async before(user: Record<string, unknown>) {
        await refuse(user);
      },
    },
    update: {
      async before(data: Record<string, unknown>) {
        await refuse(data);
      },
      async after(user: unknown) {
        const u = user !== null && typeof user === 'object' ? (user as Record<string, unknown>) : null;
        if (typeof u?.id !== 'string' || u.twoFactorEnabled === true) return;
        if (!(await unmarkCarlos(db, u.id))) return;
        await audit(db, { type: 'user.carlos', outcome: 'ok', target: { kind: 'user', id: u.id }, meta: { unmarked: true, why: 'two-factor-off' } });
        await raiseAlert(db, 'user.2fa-reset', { targetUserId: u.id, kind: 'carlos-unmarked' });
      },
    },
    delete: {
      async before(user: Record<string, unknown>) {
        if (typeof user?.id !== 'string' || !(await markedUser(db, user.id))) return;
        await audit(db, { type: 'access.denied', outcome: 'denied', target: { kind: 'user', id: user.id }, meta: { what: 'user:remove-carlos' } });
        throw new APIError('FORBIDDEN', { message: 'Request refused.' });
      },
    },
  };
}

export function createAuth(deps: Deps) {
  const { db, client, config } = deps;
  return betterAuth(
    authOptions({
      secret: config.authSecret,
      baseURL: config.baseURL,
      trustedOrigins: config.origins,
      database: mongodbAdapter(db, { client }),
      extraPlugins: deps.extraPlugins,
      databaseHooks: {
        user: carlosUserHooks(db),
        session: {
          create: {
            // Absolute lifetimes per role: admin 8 h, superadmin 1 h, never refreshed.
            async before(session, ctx) {
              const user = ctx ? await ctx.context.internalAdapter.findUserById(session.userId) : null;
              const role = (user as { role?: unknown } | null)?.role;
              if (!user || !isRole(role)) return false;
              const created = session.createdAt instanceof Date ? session.createdAt.getTime() : Date.now();
              return { data: { ...session, expiresAt: new Date(created + SESSION_TTL_MS[role]) } };
            },
          },
        },
      },
      hooks: {
        before: createAuthMiddleware(async (ctx) => {
          if (!ctx.request) return;
          if (TWO_FACTOR_SIGN_IN.has(ctx.path) && (ctx.body as { trustDevice?: unknown } | undefined)?.trustDevice !== undefined) {
            throw new APIError('BAD_REQUEST', { message: 'Request refused.' });
          }
          if (ctx.path === SIGN_IN) {
            const email = (ctx.body as { email?: unknown } | undefined)?.email;
            if (typeof email !== 'string' || email.length > 254) throw new APIError('UNAUTHORIZED', { message: 'Invalid email or password' });
            const now = Date.now();
            const { count, last } = await recentLoginFailures(db, subjectHash(config.authSecret, email), now);
            const wait = loginBackoffMs(count);
            if (wait > 0 && now - last < wait) {
              throw new APIError('TOO_MANY_REQUESTS', { message: 'Too many attempts. Try again later.' });
            }
          }
        }),
        after: createAuthMiddleware(async (ctx) => {
          if (!ctx.request) return;
          const returned = ctx.context.returned;
          const failed = isAPIError(returned) || returned instanceof Error;
          const ip = clientIp(ctx.headers);
          const now = Date.now();
          if (ctx.path === SIGN_IN) {
            if (failed) {
              const status = isAPIError(returned) ? returned.status : 'error';
              if (status === 'TOO_MANY_REQUESTS') return;
              const email = (ctx.body as { email?: unknown } | undefined)?.email;
              const subject = typeof email === 'string' ? subjectHash(config.authSecret, email) : 'none';
              await audit(db, { type: 'auth.login.failed', outcome: 'failed', ip, meta: { subject, step: 'password' } });
              await failedBurst(db, now);
              return;
            }
            const s = ctx.context.newSession;
            if (!s || (s.user as { twoFactorEnabled?: unknown }).twoFactorEnabled === true) return;
            // No TOTP yet: the session only reaches the enrollment page.
            const role = (s.user as { role?: unknown }).role;
            await audit(db, { type: 'auth.login.ok', outcome: 'ok', ip, actor: { userId: s.user.id, role: String(role) }, meta: { step: 'password', enrollment: 'pending' } });
            if (role === 'superadmin') await raiseAlert(db, 'auth.superadmin-login', { userId: s.user.id });
            return;
          }
          if (TWO_FACTOR_SIGN_IN.has(ctx.path)) {
            if (failed) {
              const status = isAPIError(returned) ? returned.status : 'error';
              if (status === 'TOO_MANY_REQUESTS') return;
              await audit(db, { type: 'auth.login.failed', outcome: 'failed', ip, meta: { subject: 'second-step', step: ctx.path.endsWith('backup-code') ? 'backup-code' : 'totp' } });
              await failedBurst(db, now);
              return;
            }
            const s = ctx.context.newSession;
            if (!s) return;
            // The TOTP code that signed in is used up: not a step-up or approval code too.
            const code = (ctx.body as { code?: unknown } | undefined)?.code;
            if (ctx.path === '/two-factor/verify-totp' && typeof code === 'string') {
              await claimApprovalCode(db, s.user.id, code).catch(() => console.error('auth: a sign-in code was not marked as used'));
            }
            const role = (s.user as { role?: unknown }).role;
            await audit(db, { type: 'auth.login.ok', outcome: 'ok', ip, actor: { userId: s.user.id, role: String(role) }, meta: { step: ctx.path.endsWith('backup-code') ? 'backup-code' : 'totp' } });
            if (role === 'superadmin') await raiseAlert(db, 'auth.superadmin-login', { userId: s.user.id });
            return;
          }
          if (ctx.path === '/sign-out' && !failed) {
            await audit(db, { type: 'auth.logout', outcome: 'ok', ip });
          }
        }),
      },
    }),
  );
}

export type Auth = ReturnType<typeof createAuth>;

const KEY = Symbol.for('ottis.panel.auth');
type Instances = Partial<Record<'server' | 'next', Auth>>;
const instances: Instances = ((globalThis as Record<symbol, unknown>)[KEY] ??= {}) as Instances;

/** One instance per process and variant ('next' adds nextCookies, given by the caller). */
export function sharedAuth(variant: 'server' | 'next', make: () => Auth): Auth {
  instances[variant] ??= make();
  return instances[variant];
}
