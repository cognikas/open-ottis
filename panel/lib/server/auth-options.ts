// Better Auth options for the panel (docs/phase-1-g.md §4, §5, §8), apart from the instance so
// tests need no database.
import type { BetterAuthOptions } from 'better-auth';
import { admin, twoFactor } from 'better-auth/plugins';
import { createAccessControl } from 'better-auth/plugins/access';
import { apiKey } from '@better-auth/api-key';
import { TOKEN_KINDS, TOKEN_LENGTH, TOKEN_PREFIX } from 'ottis/auth/tokens';
import type { TokenKind } from 'ottis/auth/tokens';
import { COLLECTIONS } from './collections.ts';
import { CLIENT_IP_HEADER } from './http-guard.ts';
import { SESSION_TTL_MS } from './access.ts';

const BA = COLLECTIONS.betterAuth;
const DAY = 24 * 60 * 60;

// admin manages nobody; superadmin manages users and their sessions, never impersonates.
const ac = createAccessControl({
  user: ['create', 'list', 'set-role', 'ban', 'impersonate', 'impersonate-admins', 'delete', 'set-password', 'set-email', 'set-phone', 'get', 'update'],
  session: ['list', 'revoke', 'delete'],
} as const);
export const AUTH_ROLES = {
  admin: ac.newRole({ user: [], session: [] }),
  superadmin: ac.newRole({
    user: ['create', 'list', 'set-role', 'ban', 'get', 'update', 'set-password'],
    session: ['list', 'revoke', 'delete'],
  }),
};

/** Token kinds and their limits live in the core (auth/tokens.js). */
export { TOKEN_KINDS, TOKEN_LENGTH, TOKEN_PREFIX };
export type { ApiTokenKind, TokenKind } from 'ottis/auth/tokens';

function tokenConfig(kind: TokenKind) {
  const k = TOKEN_KINDS[kind];
  return {
    configId: kind,
    defaultPrefix: TOKEN_PREFIX,
    defaultKeyLength: TOKEN_LENGTH,
    requireName: true,
    minimumNameLength: 3,
    maximumNameLength: 60,
    enableMetadata: true,
    // Shown once: only a short start is kept for the list, never the key.
    startingCharactersConfig: { shouldStore: true, charactersLength: TOKEN_PREFIX.length + 4 },
    keyExpiration: { defaultExpiresIn: k.defaultDays * DAY, minExpiresIn: 1, maxExpiresIn: k.maxDays },
    rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: k.perMinute },
    enableSessionForAPIKeys: false,
    storage: 'database' as const,
    deferUpdates: false,
    references: 'user' as const,
  };
}

/** Better Auth's log lines without their arguments (which can hold user records). */
function log(level: string, message: string): void {
  console.error(`better-auth ${level}: ${String(message).slice(0, 300)}`);
}

export interface AuthOptionsInput {
  secret: string;
  baseURL: string;
  trustedOrigins: readonly string[];
  /** Extra plugins (nextCookies in the Next bundle; it must come last). */
  extraPlugins?: BetterAuthOptions['plugins'];
  database?: BetterAuthOptions['database'];
  databaseHooks?: BetterAuthOptions['databaseHooks'];
  hooks?: BetterAuthOptions['hooks'];
}

export function authOptions(input: AuthOptionsInput) {
  return {
    appName: 'Ottis manager',
    secret: input.secret,
    baseURL: input.baseURL,
    basePath: '/api/auth',
    trustedOrigins: [...input.trustedOrigins],
    database: input.database,
    telemetry: { enabled: false },
    logger: { level: 'warn' as const, log },
    user: { modelName: BA.user },
    session: {
      modelName: BA.session,
      // The admin lifetime; superadmin sessions get 1 h in databaseHooks.session.create.
      expiresIn: SESSION_TTL_MS.admin / 1000,
      disableSessionRefresh: true,
      freshAge: 10 * 60,
      cookieCache: { enabled: false },
    },
    account: { modelName: BA.account, accountLinking: { enabled: false } },
    verification: { modelName: BA.verification },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 14,
      maxPasswordLength: 128,
      autoSignIn: false,
      requireEmailVerification: false,
      revokeSessionsOnPasswordReset: true,
    },
    rateLimit: {
      enabled: true,
      storage: 'database' as const,
      modelName: BA.rateLimit,
      window: 60,
      max: 60,
      customRules: {
        '/sign-in/email': { window: 60, max: 5 },
        '/two-factor/verify-totp': { window: 60, max: 5 },
        '/two-factor/verify-backup-code': { window: 60, max: 3 },
        '/sign-out': { window: 60, max: 20 },
      },
    },
    advanced: {
      useSecureCookies: false,
      cookiePrefix: 'ottis-manager',
      defaultCookieAttributes: { sameSite: 'strict' as const, httpOnly: true, path: '/' },
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER], disableIpTracking: false },
      disableCSRFCheck: false,
      disableOriginCheck: false,
    },
    plugins: [
      admin({
        ac,
        roles: AUTH_ROLES,
        defaultRole: 'admin',
        adminRoles: ['superadmin'],
        allowImpersonatingAdmins: false,
        defaultBanReason: 'banned by a superadmin',
      }),
      twoFactor({
        issuer: 'Ottis manager',
        schema: { twoFactor: { modelName: BA.twoFactor } },
        totpOptions: { digits: 6, period: 30 },
        backupCodeOptions: { amount: 10, length: 10, storeBackupCodes: 'encrypted' },
        skipVerificationOnEnable: false,
        // The route allowlist refuses trustDevice; this keeps any such cookie short.
        trustDeviceMaxAge: 1,
        twoFactorCookieMaxAge: 300,
      }),
      // loop and session tokens are created and listed here; only the tools service accepts them.
      apiKey([tokenConfig('personal'), tokenConfig('agent'), tokenConfig('loop'), tokenConfig('session')], { schema: { apikey: { modelName: BA.apikey } } }),
      ...(input.extraPlugins ?? []),
    ],
    databaseHooks: input.databaseHooks,
    hooks: input.hooks,
  } satisfies BetterAuthOptions;
}
