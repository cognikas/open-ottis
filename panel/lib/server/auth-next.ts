// The Next bundle's Better Auth instance: nextCookies lets server actions set auth cookies.
import { nextCookies } from 'better-auth/next-js';
import { createAuth, sharedAuth } from './auth.ts';
import type { Auth } from './auth.ts';
import { client, config, db } from './db.ts';

export function auth(): Auth {
  return sharedAuth('next', () => createAuth({ db: db(), client: client(), config: config(), extraPlugins: [nextCookies()] }));
}
