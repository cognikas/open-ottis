// Creates the first superadmin (docs/phase-1-g.md §3). Interactive only; password typed hidden, twice.
// Refuses when a superadmin exists. Prints nothing secret. TOTP is enrolled at first sign-in.
//
//   pnpm panel:bootstrap                 (outside Docker: reads the repo's .env)
//   pnpm panel:bootstrap --carlos        marks one superadmin as the owner user, once (docs/phase-2b.md §7)
//   pnpm panel:bootstrap --carlos-reset  lost authenticator: mark off, two-factor, sessions and tokens go
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.OTTIS_PANEL_DOTENV ??= join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env');

const { createAuth } = await import('../lib/server/auth.ts');
const { audit } = await import('../lib/server/audit.ts');
const { COLLECTIONS } = await import('../lib/server/collections.ts');
const { ConfigError } = await import('../lib/server/config.ts');
const { client, config, db, closeClient } = await import('../lib/server/db.ts');
const { isValid } = await import('../lib/server/validate.ts');

function fail(message: string): never {
  console.error(`bootstrap: ${message}`);
  process.exit(1);
}

/** Reads a line without echoing it. */
function hidden(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    stdout.write(prompt);
    let value = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          done();
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          done();
          stdout.write('\n');
          reject(new Error('cancelled'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}

if (!stdin.isTTY || !stdout.isTTY) fail('run this in an interactive terminal (it asks for a password, or with --carlos for a confirmation)');

let cfg;
try {
  cfg = config();
} catch (err) {
  fail(err instanceof ConfigError ? err.message : 'configuration could not be read');
}

// The owner user's lost authenticator, from the host only.
if (process.argv.slice(2).includes('--carlos-reset')) {
  const { CARLOS_FIELD } = await import('../lib/server/carlos.ts');
  const { hostResetCarlos } = await import('../lib/server/users.ts');
  try {
    const d = db();
    await d.command({ ping: 1 });
    const users = d.collection(COLLECTIONS.betterAuth.user);
    const rl = createInterface({ input: stdin, output: stdout });
    const email = (await rl.question('Email of the Carlos user: ')).trim().toLowerCase();
    const u = await users.findOne({ email, [CARLOS_FIELD]: { $exists: true } }, { projection: { _id: 1, name: 1 } });
    if (!u) {
      rl.close();
      fail('no marked user has that email; nothing was changed');
    }
    const sure = (await rl.question(`Take the Carlos mark off ${String(u.name)} <${email}> and reset his two-factor, sessions and tokens? Type yes: `)).trim();
    rl.close();
    if (sure !== 'yes') fail('not confirmed; nothing was changed');
    const auth = createAuth({ db: d, client: client(), config: cfg });
    const r = await hostResetCarlos(auth, d, String(u._id));
    if (r !== 'ok') fail(`not reset (${r})`);
    console.log('bootstrap: unmarked and reset. He enrolls again at his next sign-in; then run --carlos again.');
  } catch (err) {
    console.error(`bootstrap: failed (${err instanceof Error ? err.name : 'error'}); nothing secret was printed`);
    process.exitCode = 1;
  } finally {
    await closeClient();
  }
  process.exit();
}

// The owner mark, on an existing superadmin.
if (process.argv.slice(2).includes('--carlos')) {
  const { CARLOS_FIELD, markCarlosAudited } = await import('../lib/server/carlos.ts');
  const WHY: Record<string, string> = {
    'already-marked': 'a user is marked already; the mark is never moved',
    'not-found': 'no user has that email',
    'not-superadmin': 'that user is not a superadmin',
    'no-two-factor': 'that user has not enrolled two-factor yet: sign in once, enroll, then run this again',
    banned: 'that user is banned',
    race: 'another mark was written at the same time; none is kept: run this again',
    audit: 'the audit entry could not be written, so the mark was taken off again',
  };
  try {
    const d = db();
    await d.command({ ping: 1 });
    const users = d.collection(COLLECTIONS.betterAuth.user);
    if ((await users.countDocuments({ [CARLOS_FIELD]: { $exists: true } })) > 0) fail(WHY['already-marked']);
    const rl = createInterface({ input: stdin, output: stdout });
    const email = (await rl.question('Email of the superadmin who is Carlos: ')).trim().toLowerCase();
    const u = await users.findOne({ email }, { projection: { name: 1, role: 1 } });
    if (!u) {
      rl.close();
      fail(WHY['not-found']);
    }
    const sure = (await rl.question(`Mark ${String(u.name)} <${email}> (${String(u.role)}) as the Carlos user, once? Type yes: `)).trim();
    rl.close();
    if (sure !== 'yes') fail('not confirmed; nothing was written');
    const r = await markCarlosAudited(d, email, new Date());
    if (!r.ok) fail(`${WHY[r.why] ?? 'refused'}; nothing was written`);
    console.log('bootstrap: marked as the Carlos user. The talk and approvals pages are his now.');
  } catch (err) {
    console.error(`bootstrap: failed (${err instanceof Error ? err.name : 'error'}); nothing secret was printed`);
    process.exitCode = 1;
  } finally {
    await closeClient();
  }
  process.exit();
}

try {
  const d = db();
  await d.command({ ping: 1 });
  const users = d.collection(COLLECTIONS.betterAuth.user);
  if ((await users.countDocuments({ role: 'superadmin' })) > 0) {
    fail('a superadmin already exists; manage users in the panel (Users page)');
  }

  const rl = createInterface({ input: stdin, output: stdout });
  const name = (await rl.question('Name: ')).trim();
  const email = (await rl.question('Email: ')).trim().toLowerCase();
  rl.close();
  const password = await hidden('Password (at least 14 characters, not shown): ');
  const again = await hidden('Password again: ');
  if (password !== again) fail('the passwords differ; nothing was created');
  const input = { name, email, role: 'superadmin', password };
  if (!isValid('userCreate', input)) fail('a name, a valid email and a password of 14 to 128 characters are needed; nothing was created');
  if ((await users.countDocuments({ email })) > 0) fail('a user with that email exists; nothing was created');

  const auth = createAuth({ db: d, client: client(), config: cfg });
  const created = (await auth.api.createUser({ body: { email, password, name, role: 'superadmin' } })) as unknown as { user: { id: string } };
  await audit(d, { type: 'user.create', outcome: 'ok', actor: { userId: 'cli:bootstrap' }, target: { kind: 'user', id: String(created.user.id) }, meta: { role: 'superadmin', via: 'bootstrap' } });
  console.log(`bootstrap: superadmin created. Sign in at ${cfg.baseURL}/login; you will enroll TOTP first.`);
} catch (err) {
  console.error(`bootstrap: failed (${err instanceof Error ? err.name : 'error'}); nothing secret was printed`);
  process.exitCode = 1;
} finally {
  await closeClient();
}
