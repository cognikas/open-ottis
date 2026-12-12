// Panel, the code entered for an approval (docs/phase-2b.md §7), with a real TOTP from a fake secret: one code approves one approval, once,
// and is not shared with step-up or enrollment. Better Auth's memory adapter; the step-up collection is emulated in memory.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { approveApproval } from '../../panel/lib/server/approvals.ts';
import { authOptions } from '../../panel/lib/server/auth-options.ts';
import { COLLECTIONS, TOOLS_COLLECTIONS } from '../../panel/lib/server/collections.ts';
import { finishEnrollment, secretFromUri, startEnrollment, stepUp, verifyApprovalCode } from '../../panel/lib/server/stepup.ts';
import { memDb } from '../tools/send-helpers.js';

const panelRequire = createRequire(new URL('../../panel/package.json', import.meta.url));
const MIN = 60_000;

/** RFC 6238 with SHA-1, 6 digits, 30 seconds: what an authenticator shows for this secret now. */
function totp(base32, at = Date.now()) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of base32.replace(/=+$/, '').toUpperCase()) bits += alphabet.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

/** ottismanager_stepup in memory: the three writes stepup.ts makes, each applied in one step. */
function stepUpCollection() {
  const docs = new Map();
  return {
    docs,
    async findOne(filter) {
      return docs.get(filter._id) ?? null;
    },
    async findOneAndUpdate(filter, update, opts = {}) {
      const before = docs.get(filter._id) ?? null;
      let after;
      if (Array.isArray(update)) {
        // reserveAttempt's pipeline: a new window (or none yet) starts at 1, else the count goes up.
        const set = update[0].$set;
        const windowStart = set.count.$cond[0].$lte[1];
        const now = set.at.$cond[1];
        const fresh = !before || !(before.at > windowStart);
        after = { _id: filter._id, userId: set.userId, count: fresh ? 1 : (before.count ?? 0) + 1, at: fresh ? now : before.at };
      } else {
        if (!before && !opts.upsert) return null;
        after = { ...(before ?? { _id: filter._id }), ...update.$set };
      }
      docs.set(filter._id, after);
      return opts.returnDocument === 'before' ? before : after;
    },
    async updateOne(filter, update, opts = {}) {
      const before = docs.get(filter._id);
      if (!before && !opts.upsert) return { matchedCount: 0, modifiedCount: 0 };
      docs.set(filter._id, { ...(before ?? { _id: filter._id }), ...update.$set });
      return { matchedCount: before ? 1 : 0, modifiedCount: 1, upsertedCount: before ? 0 : 1 };
    },
    async deleteOne(filter) {
      return { deletedCount: docs.delete(filter._id) ? 1 : 0 };
    },
  };
}

const ids = ['apr:0123456789abcdef0001', 'apr:0123456789abcdef0002'];
const pending = (id) => ({ _id: id, status: 'pending', at: new Date(Date.now() - MIN), tool: 'send_message', text: 'The fake menu is ready.' });

/** A superadmin enrolled with a fresh fake secret, signed in; the panel's database with two pending approvals. */
async function enrolled() {
  const { betterAuth } = await import(pathToFileURL(panelRequire.resolve('better-auth')).href);
  const { memoryAdapter } = await import(pathToFileURL(panelRequire.resolve('better-auth/adapters/memory')).href);
  const tables = Object.fromEntries(Object.values(COLLECTIONS.betterAuth).map((n) => [n, []]));
  const auth = betterAuth(
    authOptions({
      secret: 'fake-secret-for-tests-only-abcdefghijklmnopqrstuv',
      baseURL: 'http://localhost:3000',
      trustedOrigins: ['http://localhost:3000'],
      database: memoryAdapter(tables),
    }),
  );
  const password = 'fake-password-for-tests-only';
  await auth.api.createUser({ body: { email: 'carlos@example.test', password, name: 'Fake Carlos', role: 'superadmin' } });
  const signIn = await auth.api.signInEmail({ body: { email: 'carlos@example.test', password }, returnHeaders: true });
  let cookie = signIn.headers.get('set-cookie').split(';')[0];
  const enable = await auth.api.enableTwoFactor({ body: { password }, headers: new Headers({ cookie }) });
  const secret = secretFromUri(enable.totpURI);
  assert.ok(secret);
  // Enrollment ends with a code from a minute ago (still in Better Auth's window), never the one under test.
  const done = await auth.api.verifyTOTP({ body: { code: totp(secret, Date.now() - 30_000) }, headers: new Headers({ cookie }), returnHeaders: true });
  const renewed = (done.headers.get('set-cookie') ?? '').split(/,(?=\s*[\w.-]+=)/).map((c) => c.trim().split(';')[0]);
  cookie = renewed.find((c) => c.startsWith(cookie.split('=')[0] + '=')) ?? cookie;
  const headers = new Headers({ cookie });
  const session = await auth.api.getSession({ headers });
  assert.equal(tables[COLLECTIONS.betterAuth.user][0].twoFactorEnabled, true);
  const who = { userId: session.user.id, role: 'superadmin', sessionId: session.session.id };

  const m = memDb();
  m.docs(TOOLS_COLLECTIONS.approvals).push(...ids.map(pending));
  m.docs(TOOLS_COLLECTIONS.state).push({ _id: 'state', running: true, at: new Date() });
  const steps = stepUpCollection();
  const db = { collection: (name) => (name === COLLECTIONS.panel.stepUp ? steps : m.db.collection(name)) };
  const approve = (id, code) => approveApproval(db, { userId: who.userId, role: 'superadmin' }, id, () => verifyApprovalCode(auth, db, headers, who, code));
  return { auth, db, m, headers, who, secret, approve, statusOf: (id) => m.docs(TOOLS_COLLECTIONS.approvals).find((p) => p._id === id).status };
}

describe('the approval code, with a real TOTP', () => {
  test('a wrong code is refused; one code approves one approval, once: on a second approval it is reused', async () => {
    const e = await enrolled();
    const code = totp(e.secret);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    assert.equal(await e.approve(ids[0], wrong), 'code-invalid');
    assert.equal(await e.approve(ids[0], code), 'approved');
    assert.equal(await e.approve(ids[1], code), 'code-reused');
    assert.deepEqual(ids.map(e.statusOf), ['approved', 'pending']);
    const failed = e.m.docs(COLLECTIONS.panel.audit).filter((a) => a.type === 'auth.stepup.failed').map((a) => a.meta.step);
    assert.deepEqual(failed, ['approval', 'approval-reused']);
  });

  test('a code used for a step-up is not an approval code too', async () => {
    const e = await enrolled();
    const code = totp(e.secret);
    assert.equal(await stepUp(e.auth, e.db, e.headers, e.who, code), 'ok');
    assert.equal(await e.approve(ids[0], code), 'code-reused');
    assert.equal(e.statusOf(ids[0]), 'pending');
  });

  test('nor the reverse: a code used for an approval is not a step-up', async () => {
    const e = await enrolled();
    const code = totp(e.secret);
    assert.equal(await e.approve(ids[0], code), 'approved');
    assert.equal(await stepUp(e.auth, e.db, e.headers, e.who, code), 'reused');
    assert.equal(await e.db.collection(COLLECTIONS.panel.stepUp).findOne({ _id: e.who.sessionId }), null, 'no step-up recorded');
  });

  test('the code that finished enrollment is used up: not a step-up or an approval code too', async () => {
    const { betterAuth } = await import(pathToFileURL(panelRequire.resolve('better-auth')).href);
    const { memoryAdapter } = await import(pathToFileURL(panelRequire.resolve('better-auth/adapters/memory')).href);
    const tables = Object.fromEntries(Object.values(COLLECTIONS.betterAuth).map((n) => [n, []]));
    const auth = betterAuth(
      authOptions({ secret: 'fake-secret-for-tests-only-abcdefghijklmnopqrstuv', baseURL: 'http://localhost:3000', trustedOrigins: ['http://localhost:3000'], database: memoryAdapter(tables) }),
    );
    const password = 'fake-password-for-tests-only';
    await auth.api.createUser({ body: { email: 'new@example.test', password, name: 'Fake New', role: 'superadmin' } });
    const signIn = await auth.api.signInEmail({ body: { email: 'new@example.test', password }, returnHeaders: true });
    const headers = new Headers({ cookie: signIn.headers.get('set-cookie').split(';')[0] });
    const session = await auth.api.getSession({ headers });
    const who = { userId: session.user.id, role: 'superadmin', sessionId: session.session.id };
    const steps = stepUpCollection();
    const m = memDb();
    const db = { collection: (name) => (name === COLLECTIONS.panel.stepUp ? steps : m.db.collection(name)) };
    const start = await startEnrollment(auth, db, headers, who, password);
    assert.equal(start.ok, true);
    const code = totp(start.secret);
    assert.equal(await finishEnrollment(auth, db, headers, who, code), 'ok');
    assert.equal(tables[COLLECTIONS.betterAuth.user][0].twoFactorEnabled, true);
    // Enrolling renewed the session: sign in again, the second step with the code of the 30 s before.
    const cookiesOf = (res) => (res.headers.get('set-cookie') ?? '').split(/,(?=\s*[\w.-]+=)/).map((c) => c.trim().split(';')[0]).filter(Boolean).join('; ');
    const again = await auth.api.signInEmail({ body: { email: 'new@example.test', password }, returnHeaders: true });
    assert.equal(again.response.twoFactorRedirect, true);
    const second = await auth.api.verifyTOTP({ body: { code: totp(start.secret, Date.now() - 30_000) }, headers: new Headers({ cookie: cookiesOf(again) }), returnHeaders: true });
    const signedIn = new Headers({ cookie: cookiesOf(second) });
    const now = await auth.api.getSession({ headers: signedIn });
    const who2 = { userId: now.user.id, role: 'superadmin', sessionId: now.session.id };
    assert.equal(await stepUp(auth, db, signedIn, who2, code), 'reused');
    assert.equal(await verifyApprovalCode(auth, db, signedIn, who2, code), 'reused');
    // A code of its own still works.
    assert.equal(await stepUp(auth, db, signedIn, who2, totp(start.secret, Date.now() + 30_000)), 'ok');
  });

  test('two approvals sent at once with one code: one approved, the other told the code was used', async () => {
    const e = await enrolled();
    const code = totp(e.secret);
    const outcomes = await Promise.all(ids.map((id) => e.approve(id, code)));
    assert.deepEqual([...outcomes].sort(), ['approved', 'code-reused']);
    assert.deepEqual(ids.map(e.statusOf).sort(), ['approved', 'pending']);
  });
});
