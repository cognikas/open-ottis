// Proposals end to end on ottis_test (docs/phase-2.md §6 to §8): create and its checks, the daily caps, approve and the guarded apply, conflicts, expiry,
// the token API, and the roles (last suite). The panel side runs as ottis_migrate here. Skipped unless OTTIS_TEST_DB=1 (pnpm test:db). Fake data only.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { readEnv } from '../../scripts/lib/env.mjs';
import { migrate } from '../../db/migrate.js';
import { PolicyWriteRefused, readApplied, readStored, readVersion, writePolicy } from '../../db/policy-write.js';
import { POLICY_COLLECTIONS, applyOps, docDigest, recheckApply } from '../../policy/proposals.js';
import { plannedRules } from '../../seed/index.js';
import { defaults, plan } from '../seed/helpers.js';
import {
  APPROVED_MS,
  applyProposal,
  approveProposal,
  createProposal,
  DAILY_ATTEMPTS,
  DAILY_CAP,
  getProposal,
  listProposals,
  rejectProposal,
  withdrawProposal,
  withdrawTokenProposals,
} from '../../panel/lib/server/proposals.ts';
import { handleApi } from '../../panel/lib/server/api-v1.ts';

const TEST_DB = 'ottis_test';
const enabled = process.env.OTTIS_TEST_DB === '1';
const ENV = new URL('../../.env', import.meta.url);
const KEY = Buffer.alloc(32, 7);
const STAMP = '2026-12-04T05:00:00.000Z';
const ADMIN = { kind: 'user', userId: 'fake-admin-1', role: 'admin' };
const SUPER = { userId: 'fake-super-1', role: 'superadmin' };
const AGENT = { kind: 'token', userId: 'fake-admin-1', role: 'admin', tokenId: 'fake-token-1', tokenKind: 'agent', purpose: 'fake agent' };

function connect(username, password) {
  const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port } = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT']);
  return new MongoClient(`mongodb://${host}:${port}/${TEST_DB}?directConnection=true`, { auth: { username, password }, authSource: 'admin', serverSelectionTimeoutMS: 5000 });
}

/** The fake policy: the seed's fixture plan with every default rule, as a seed would store it. */
function fakePolicy() {
  const docs = plan().docs;
  return { ...docs, rules: plannedRules(docs, defaults()) };
}

/** Stores the fake policy after the migrations (which already hold the locked rules: those stay theirs). */
async function storePolicy(db, only = null) {
  for (const [coll, docs] of Object.entries(fakePolicy())) {
    if (only && !only.includes(coll)) continue;
    const have = new Set(await db.collection(coll).distinct('_id'));
    const missing = docs.filter((d) => !have.has(d._id));
    if (missing.length) await db.collection(coll).insertMany(structuredClone(missing));
  }
}

describe('proposals (ottis_test)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
  let client;
  let db;
  const writer = (extra = {}) => ({ digestKey: KEY, dbName: TEST_DB, policyWriter: (fn) => fn(client), tokenStanding: async () => 'active', ...extra });
  const proposals = () => db.collection('ottismanager_proposals');
  const audits = (filter) => db.collection('ottismanager_audit').find(filter).toArray();
  const alerts = (filter) => db.collection('ottismanager_alerts').countDocuments(filter);
  const rule = (id) => db.collection('rules').findOne({ _id: id });
  const update = (docId, set, reason = 'fake reason') => ({ op: 'update', collection: 'rules', docId, change: { set }, reason });
  /** Marks a stored proposal approved by SUPER (as approveProposal does), without applying it. */
  const approved = (id, at = new Date()) => proposals().updateOne({ _id: id }, { $set: { status: 'approved', decidedBy: SUPER, decidedAt: at, expiresAt: new Date(at.getTime() + APPROVED_MS) } });

  before(async () => {
    client = connect('ottis_migrate', readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD']).OTTIS_MONGO_MIGRATE_PASSWORD);
    await client.connect();
    db = client.db(TEST_DB);
    assert.equal(db.databaseName, 'ottis_test'); // before any write
  });

  after(async () => {
    if (db) await db.dropDatabase();
    await client?.close();
  });

  beforeEach(async () => {
    await db.dropDatabase();
    await migrate(db);
    await storePolicy(db);
  });

  test('create: checked, stored pending with its review, audited and alerted; a second one on the document is refused', async () => {
    const r = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    assert.equal(r.ok, true);
    const p = await getProposal(db, r.proposal._id);
    assert.equal(p.status, 'pending');
    assert.equal(p.base, STAMP);
    assert.match(p.baseDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual(p.review.widening, ['priority']);
    assert.deepEqual(p.review.prompt, []);
    assert.deepEqual(p.review.diff, [{ path: 'priority' }]);
    assert.deepEqual(p.before, { priority: 650 }, 'the stored value the update replaces');
    assert.equal(p.expiresAt.getTime() - p.at.getTime(), 7 * 24 * 60 * 60 * 1000);
    assert.equal(await db.collection('ottismanager_audit').countDocuments({ type: 'proposal.create', outcome: 'ok', 'target.id': p._id }), 1);
    assert.equal(await alerts({ type: 'proposal.created', 'ids.proposalId': p._id }), 1);
    assert.deepEqual(await createProposal(db, AGENT, update('rule:wake.trivial', { priority: 640 }), { digestKey: KEY }), { ok: false, code: 'open-exists' });
    // Refused before anything is stored.
    assert.equal((await createProposal(db, ADMIN, update('rule:send.secrets', { priority: 1 }), { digestKey: KEY })).code, 'locked-rule');
    assert.equal((await createProposal(db, ADMIN, update('rule:wake.named', { locked: true }), { digestKey: KEY })).code, 'forbidden-field');
    assert.equal((await createProposal(db, ADMIN, { ...update('rule:wake.named', { priority: 1 }), reason: 'bidi \u202e text' }, { digestKey: KEY })).code, 'bad-reason');
    assert.equal((await createProposal(db, ADMIN, update('rule:wake.named', { reason: 'fake\u200breason' }), { digestKey: KEY })).code, 'hidden-characters');
    assert.equal(await proposals().countDocuments({}), 1);
    // Every refused create is audited, with its code and nothing of its values.
    const refused = await audits({ type: 'proposal.create', outcome: 'failed' });
    assert.deepEqual(refused.map((a) => a.meta.refusal).sort(), ['bad-reason', 'forbidden-field', 'hidden-characters', 'locked-rule', 'open-exists']);
    for (const a of refused) {
      assert.deepEqual(Object.keys(a.meta).sort(), ['collection', 'refusal', 'via']);
      assert.equal(a.target, undefined);
    }
  });

  test('approve: the guarded apply writes the change, bumps the version, records the proposal in policy_applied', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    const r = await approveProposal(db, SUPER, proposal._id, writer());
    assert.deepEqual(r, { ok: true, status: 'applied', version: 1, widening: ['priority'] });
    const written = await rule('rule:wake.trivial');
    assert.equal(written.priority, 645);
    assert.notEqual(written.updatedAt, STAMP);
    const v = await readVersion(db);
    assert.equal(v.n, 1);
    assert.deepEqual(v.by, { kind: 'proposal', id: proposal._id });
    assert.equal(v.applied, undefined);
    const record = await readApplied(db, proposal._id);
    assert.equal(record.version, 1);
    assert.ok(record.at instanceof Date);
    const p = await getProposal(db, proposal._id);
    assert.equal(p.status, 'applied');
    // The live document now holds the change; the old value is still on the proposal.
    assert.deepEqual(p.before, { priority: 650 });
    assert.deepEqual(p.decidedBy, { userId: SUPER.userId, role: 'superadmin' });
    assert.equal(p.applyClaim, undefined);
    const trail = await audits({ 'target.id': proposal._id });
    assert.deepEqual(trail.map((a) => a.type).sort(), ['proposal.apply', 'proposal.approve', 'proposal.create']);
    assert.equal(trail.find((a) => a.type === 'proposal.approve').meta.selfApproved, false);
    assert.equal(await alerts({ type: 'proposal.widening-applied' }), 1);
    // Once decided, it cannot be decided again.
    assert.deepEqual(await approveProposal(db, SUPER, proposal._id, writer()), { ok: false, error: 'conflict' });
    assert.deepEqual(await rejectProposal(db, SUPER, proposal._id), { ok: false, error: 'conflict' });
  });

  test('a superadmin approving their own proposal (or their token’s) is marked selfApproved', async () => {
    const own = { userId: 'fake-admin-1', role: 'superadmin' };
    const { proposal } = await createProposal(db, AGENT, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    assert.equal((await approveProposal(db, own, proposal._id, writer())).status, 'applied');
    const [approve] = await audits({ type: 'proposal.approve', 'target.id': proposal._id });
    assert.equal(approve.meta.selfApproved, true);
    const [apply] = await audits({ type: 'proposal.apply', 'target.id': proposal._id });
    assert.equal(apply.meta.selfApproved, true);
  });

  test('a create is written as a new document, stamped, unlocked', async () => {
    const doc = { action: 'wake', priority: 700, effect: 'deny', when: { all: [{ path: 'message.type', op: 'eq', value: 'sticker' }] }, reason: 'fake-sticker', obligations: [], enabled: true };
    const { proposal } = await createProposal(db, AGENT, { op: 'create', collection: 'rules', docId: 'rule:wake.fake-sticker', change: { doc }, reason: 'fake reason' }, { digestKey: KEY });
    assert.deepEqual(proposal.review.widening, ['new']);
    assert.equal('before' in (await getProposal(db, proposal._id)), false, 'a create replaces nothing');
    assert.equal((await approveProposal(db, SUPER, proposal._id, writer())).status, 'applied');
    const written = await rule('rule:wake.fake-sticker');
    assert.equal(written.locked, false);
    assert.equal(written.createdAt, written.updatedAt);
  });

  test('a document changed after the proposal: the apply is refused, nothing written, alerted', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    // Someone else changes a field without touching updatedAt: the digest still sees it.
    await db.collection('rules').updateOne({ _id: 'rule:wake.trivial' }, { $set: { reason: 'changed by someone else' } });
    const r = await approveProposal(db, SUPER, proposal._id, writer());
    assert.deepEqual(r, { ok: true, status: 'refused', code: 'changed' });
    const now = await rule('rule:wake.trivial');
    assert.equal(now.priority, 650);
    assert.equal(now.reason, 'changed by someone else');
    assert.equal((await readVersion(db)).n, 0);
    assert.equal(await readApplied(db, proposal._id), null);
    assert.deepEqual((await getProposal(db, proposal._id)).refusal, { code: 'changed' });
    assert.equal(await db.collection('ottismanager_audit').countDocuments({ type: 'proposal.refuse', 'target.id': proposal._id, 'meta.refusal': 'changed' }), 1);
    assert.equal(await alerts({ type: 'proposal.refused', 'ids.proposalId': proposal._id }), 1);
  });

  test('a field the runtime maintains does not count as a change: a session seen meanwhile still applies', async () => {
    const { proposal } = await createProposal(db, ADMIN, { op: 'update', collection: 'sessions', docId: 'session:fake-reader', change: { set: { name: 'Fake reader two' } }, reason: 'fake reason' }, { digestKey: KEY });
    await db.collection('sessions').updateOne({ _id: 'session:fake-reader' }, { $set: { lastSeenAt: new Date().toISOString() } });
    assert.equal((await approveProposal(db, SUPER, proposal._id, writer())).status, 'applied');
    const s = await db.collection('sessions').findOne({ _id: 'session:fake-reader' });
    assert.equal(s.name, 'Fake reader two');
    assert.ok(s.lastSeenAt, 'the runtime field is kept');
  });

  test('before: set and unset fields as stored, an absent field left out; the API never shows it', async () => {
    // Set: a field the rule has (priority) and one it does not have (description).
    const named = await rule('rule:wake.named');
    assert.equal(named.description, undefined);
    const a = await createProposal(db, AGENT, update('rule:wake.named', { priority: 455, description: 'fake new description' }), { digestKey: KEY });
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.deepEqual((await getProposal(db, a.proposal._id)).before, { priority: named.priority });
    // Unset: a field the rule has.
    const filterId = 'rule:relay.fake-family.fake-builder.filter';
    const filter = await rule(filterId);
    assert.equal(typeof filter.description, 'string');
    const b = await createProposal(db, AGENT, { op: 'update', collection: 'rules', docId: filterId, change: { unset: ['description'] }, reason: 'fake reason' }, { digestKey: KEY });
    assert.equal(b.ok, true, JSON.stringify(b));
    const p = await getProposal(db, b.proposal._id);
    assert.deepEqual(p.before, { description: filter.description });
    // The token API shows neither before nor its values.
    const api = await handleApi(new Request(`http://ottis-panel.localhost:4784/api/v1/proposals/${p._id}`, { headers: { authorization: `Bearer ottis_${'a'.repeat(64)}` } }), {
      db: async () => db,
      checkToken: async () => ({ ok: true, token: { id: AGENT.tokenId, userId: 'fake-admin-1', kind: 'agent', scopes: ['policy:read', 'rules:propose'], role: 'admin', purpose: AGENT.purpose } }),
      digestKey: () => KEY,
    });
    assert.equal(api.status, 200);
    const body = await api.json();
    assert.equal(body.id, p._id);
    assert.equal('before' in body, false);
    assert.ok(!JSON.stringify(body).includes(filter.description));
    // Applied: the description is gone from the rule, still recorded on the proposal.
    assert.equal((await approveProposal(db, SUPER, p._id, writer())).status, 'applied');
    assert.equal((await rule(filterId)).description, undefined);
    assert.equal((await getProposal(db, p._id)).before.description, filter.description);
  });

  test('a locked rule is refused at the apply too, even if a proposal for one was stored', async () => {
    const stored = await readStored(db, POLICY_COLLECTIONS);
    const target = stored.rules.find((r) => r._id === 'rule:send.secrets');
    // Stored by hand: createProposal never stores one (see the first test).
    await proposals().insertOne({
      _id: 'proposal:20261208-lockedrule',
      at: new Date(),
      expiresAt: new Date(Date.now() + 86_400_000),
      by: { kind: 'user', id: ADMIN.userId, role: 'admin' },
      op: 'update',
      collection: 'rules',
      docId: target._id,
      base: target.updatedAt,
      baseDigest: docDigest('rules', target, KEY),
      change: { set: { priority: 1 } },
      reason: 'fake reason',
      review: { widening: [] },
      status: 'approved',
    });
    const r = await applyProposal(db, SUPER, 'proposal:20261208-lockedrule', writer());
    assert.deepEqual(r, { ok: true, status: 'refused', code: 'locked-rule' });
    assert.deepEqual(await rule('rule:send.secrets'), target);
    assert.equal((await readVersion(db)).n, 0);
  });

  test('the version bump: a seed write that lands during an apply makes the apply run again on the new state', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    const p = await getProposal(db, proposal._id);
    const opts = { now: new Date().toISOString(), digestKey: KEY };
    const seed = async (docId, set) => {
      const stored = await readStored(db, ['rules']);
      const current = stored.rules.find((r) => r._id === docId);
      const ops = { rules: [{ id: docId, filter: { _id: docId, updatedAt: current.updatedAt }, update: { $set: { ...set, updatedAt: opts.now } }, upsert: false }] };
      return writePolicy(client, TEST_DB, { collections: ['rules'], expected: ops, recheck: async () => ({ ops, blockers: [] }), by: { kind: 'seed' }, now: opts.now });
    };
    const run = async (racing) => {
      const current = await rule(p.docId);
      const seen = [];
      const recheck = async (stored, version, ctx) => {
        seen.push(version.n);
        // After our snapshot, before our commit: the other writer commits.
        if (seen.length === 1) await racing();
        return recheckApply(p, stored, ctx, opts);
      };
      return { seen, result: writePolicy(client, TEST_DB, { collections: POLICY_COLLECTIONS, expected: applyOps(p, current, opts.now), recheck, by: { kind: 'proposal', id: p._id }, now: opts.now }) };
    };
    // A seed write on another document: the apply conflicts on the version, runs again, and writes.
    const first = await run(() => seed('rule:wake.named', { description: 'fake seed write' }));
    assert.equal((await first.result).version, 2);
    assert.deepEqual(first.seen, [0, 1]);
    assert.equal((await rule('rule:wake.trivial')).priority, 645);
    assert.equal((await rule('rule:wake.named')).description, 'fake seed write');

    // A seed write on the same document: the run again sees the change and refuses; nothing of ours.
    // (The applied record is removed by hand here: as ottis_policy, nobody can.)
    await db.collection('policy_applied').deleteOne({ _id: p._id });
    await db.collection('rules').updateOne({ _id: 'rule:wake.trivial' }, { $set: { priority: 650, updatedAt: p.base } });
    const second = await run(() => seed('rule:wake.trivial', { reason: 'fake seed reason' }));
    await assert.rejects(second.result, (e) => e instanceof PolicyWriteRefused && e.code === 'blocked' && e.detail === 'changed');
    assert.deepEqual(second.seen, [2, 3]);
    assert.equal((await rule('rule:wake.trivial')).priority, 650);
    assert.equal((await readVersion(db)).n, 3);
  });

  test('exactly once: a write that already committed is recognized, recorded with the approver as actor, alerted, not written twice', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    await approved(proposal._id);
    // The write commits, and the panel loses the answer (the proposal stays approved).
    const p = await getProposal(db, proposal._id);
    const now = new Date().toISOString();
    await writePolicy(client, TEST_DB, {
      collections: POLICY_COLLECTIONS,
      expected: applyOps(p, await rule(p.docId), now),
      recheck: (stored, _v, ctx) => recheckApply(p, stored, ctx, { now, digestKey: KEY }),
      by: { kind: 'proposal', id: p._id },
      now,
    });
    // Writing it again is refused inside the transaction, whatever the recheck says.
    await assert.rejects(
      writePolicy(client, TEST_DB, { collections: POLICY_COLLECTIONS, expected: {}, recheck: async () => ({ ops: {}, blockers: [] }), by: { kind: 'proposal', id: p._id }, now }),
      (e) => e instanceof PolicyWriteRefused && e.code === 'already-applied',
    );
    const someoneElse = { userId: 'fake-super-2', role: 'superadmin' };
    const r = await applyProposal(db, someoneElse, p._id, writer());
    assert.deepEqual(r, { ok: true, status: 'applied', version: 1, widening: ['priority'], reconciled: true });
    assert.equal((await readVersion(db)).n, 1);
    const after = await getProposal(db, p._id);
    assert.deepEqual(after.applied, { version: 1, reconciled: true });
    const [apply] = await audits({ type: 'proposal.apply', 'target.id': p._id });
    assert.equal(apply.actor.userId, SUPER.userId, 'the approver, not who clicked apply again');
    assert.equal(apply.meta.reconciled, true);
    assert.deepEqual(apply.meta.widening, ['priority']);
    assert.equal(await alerts({ type: 'proposal.widening-applied', 'ids.proposalId': p._id }), 1);
  });

  test('a writer that is unavailable: nothing written, the proposal stays approved and applies later', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    const down = writer({ policyWriter: async () => Promise.reject(Object.assign(new Error('fake'), { name: 'PolicyWriterUnavailable' })) });
    assert.deepEqual(await approveProposal(db, SUPER, proposal._id, down), { ok: false, error: 'unavailable' });
    const p = await getProposal(db, proposal._id);
    assert.equal(p.status, 'approved');
    assert.equal(p.expiresAt.getTime() - p.decidedAt.getTime(), APPROVED_MS);
    assert.equal(p.applyClaim, undefined, 'the claim was released');
    assert.equal((await rule('rule:wake.trivial')).priority, 650);
    assert.equal((await applyProposal(db, SUPER, proposal._id, writer())).status, 'applied');
  });

  test('an unknown outcome: said so, and "apply again" reconciles a write that did commit, once', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    // The write commits, then the connection breaks before the answer arrives.
    const lost = writer({
      policyWriter: async (fn) => {
        await fn(client);
        throw Object.assign(new Error('fake connection reset'), { name: 'MongoNetworkError' });
      },
    });
    assert.deepEqual(await approveProposal(db, SUPER, proposal._id, lost), { ok: true, status: 'unknown' });
    const p = await getProposal(db, proposal._id);
    assert.equal(p.status, 'approved');
    assert.equal(p.applyClaim, undefined);
    const r = await applyProposal(db, SUPER, proposal._id, writer());
    assert.equal(r.status, 'applied');
    assert.equal(r.reconciled, true);
    assert.equal((await readVersion(db)).n, 1, 'written once');
    // And when nothing committed: apply again writes it.
    const other = (await createProposal(db, ADMIN, update('rule:wake.named', { priority: 455 }), { digestKey: KEY })).proposal;
    const broken = writer({ policyWriter: async () => Promise.reject(Object.assign(new Error('fake'), { name: 'MongoNetworkError' })) });
    assert.deepEqual(await approveProposal(db, SUPER, other._id, broken), { ok: true, status: 'unknown' });
    const again = await applyProposal(db, SUPER, other._id, writer());
    assert.equal(again.status, 'applied');
    assert.equal(again.reconciled, undefined);
    assert.equal((await readVersion(db)).n, 2);
  });

  test('an approved proposal not applied within 24 hours expires; one whose write committed is recorded as applied instead', async () => {
    const t0 = new Date();
    const later = new Date(t0.getTime() + APPROVED_MS + 60_000);
    const a = (await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY })).proposal;
    await approved(a._id, t0);
    assert.deepEqual(await applyProposal(db, SUPER, a._id, writer({ now: later })), { ok: true, status: 'expired' });
    assert.equal((await getProposal(db, a._id, later)).status, 'expired');
    assert.equal((await rule('rule:wake.trivial')).priority, 650);
    assert.equal(await db.collection('ottismanager_audit').countDocuments({ type: 'proposal.expire', 'target.id': a._id }), 1);

    const b = (await createProposal(db, ADMIN, update('rule:wake.named', { priority: 455 }), { digestKey: KEY })).proposal;
    await approved(b._id, t0);
    const pb = await getProposal(db, b._id);
    const now = t0.toISOString();
    await writePolicy(client, TEST_DB, { collections: POLICY_COLLECTIONS, expected: applyOps(pb, await rule(pb.docId), now), recheck: (stored, _v, ctx) => recheckApply(pb, stored, ctx, { now, digestKey: KEY }), by: { kind: 'proposal', id: pb._id }, now });
    const read = await getProposal(db, b._id, later);
    assert.equal(read.status, 'applied');
    assert.equal(read.applied.reconciled, true);
  });

  test("a token's proposal needs its token active: refused at approve and at apply; revoking withdraws its pending ones", async () => {
    const revoked = writer({ tokenStanding: async () => 'revoked' });
    const a = (await createProposal(db, AGENT, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY })).proposal;
    assert.deepEqual(await approveProposal(db, SUPER, a._id, revoked), { ok: true, status: 'refused', code: 'proposer-revoked' });
    const pa = await getProposal(db, a._id);
    assert.equal(pa.status, 'refused');
    assert.deepEqual(pa.refusal, { code: 'proposer-revoked' });
    assert.equal((await rule('rule:wake.trivial')).priority, 650);

    // Approved while active, the owner banned before the apply.
    const b = (await createProposal(db, AGENT, update('rule:wake.named', { priority: 455 }), { digestKey: KEY })).proposal;
    await approved(b._id);
    assert.deepEqual(await applyProposal(db, SUPER, b._id, writer({ tokenStanding: async () => 'owner' })), { ok: true, status: 'refused', code: 'proposer-revoked' });
    assert.equal((await readVersion(db)).n, 0);

    // A panel user's proposal does not depend on any token.
    const c = (await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 640 }), { digestKey: KEY })).proposal;
    assert.equal((await approveProposal(db, SUPER, c._id, revoked)).status, 'applied');

    // Revoking the token (or the kill switch) withdraws its pending proposals, and only those.
    const d = (await createProposal(db, AGENT, update('rule:wake.empty', { description: 'fake d' }), { digestKey: KEY })).proposal;
    const other = { ...AGENT, tokenId: 'fake-token-2' };
    const e = (await createProposal(db, other, update('rule:wake.not-addressed', { description: 'fake e' }), { digestKey: KEY })).proposal;
    assert.equal(await withdrawTokenProposals(db, { tokenId: AGENT.tokenId }, SUPER, 'token-revoked'), 1);
    assert.equal((await getProposal(db, d._id)).status, 'withdrawn');
    assert.equal((await getProposal(db, e._id)).status, 'pending');
    assert.equal(await withdrawTokenProposals(db, { tokenKind: 'agent' }, SUPER, 'kill-switch'), 1);
    assert.equal((await getProposal(db, e._id)).status, 'withdrawn');
    const [w] = await audits({ type: 'proposal.withdraw', 'meta.why': 'kill-switch' });
    assert.equal(w.meta.count, 1);
  });

  test('two applies at once: one claims, the other is refused as a conflict', async () => {
    const { proposal } = await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY });
    await approved(proposal._id);
    const results = await Promise.all([applyProposal(db, SUPER, proposal._id, writer()), applyProposal(db, SUPER, proposal._id, writer())]);
    assert.deepEqual(results.map((r) => (r.ok ? r.status : r.error)).sort(), ['applied', 'conflict']);
    assert.equal((await readVersion(db)).n, 1);
  });

  test('withdraw (the proposer only), reject (pending, or approved and not running), expiry on read', async () => {
    const a = (await createProposal(db, ADMIN, update('rule:wake.trivial', { priority: 645 }), { digestKey: KEY })).proposal;
    assert.deepEqual(await withdrawProposal(db, { userId: 'fake-someone-else', role: 'admin' }, a._id), { ok: false, error: 'conflict' });
    assert.deepEqual(await withdrawProposal(db, { userId: ADMIN.userId, role: 'admin' }, a._id), { ok: true });
    assert.equal((await getProposal(db, a._id)).status, 'withdrawn');

    const b = (await createProposal(db, AGENT, update('rule:wake.trivial', { priority: 640 }), { digestKey: KEY })).proposal;
    assert.deepEqual(await rejectProposal(db, SUPER, b._id), { ok: true });
    assert.equal((await getProposal(db, b._id)).status, 'rejected');

    const c = (await createProposal(db, AGENT, update('rule:wake.named', { priority: 455 }), { digestKey: KEY })).proposal;
    await proposals().updateOne({ _id: c._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const listed = await listProposals(db, { tokenId: AGENT.tokenId, status: 'expired' });
    assert.deepEqual(listed.items.map((p) => p._id), [c._id]);
    assert.equal(await db.collection('ottismanager_audit').countDocuments({ type: 'proposal.expire', 'target.id': c._id }), 1);
    assert.deepEqual(await approveProposal(db, SUPER, c._id, writer()), { ok: false, error: 'conflict' });
    // An expired proposal no longer holds the document.
    assert.equal((await createProposal(db, AGENT, update('rule:wake.named', { priority: 456 }), { digestKey: KEY })).ok, true);
  });

  test(`the daily caps: ${DAILY_CAP} accepted a day per proposer`, async () => {
    const free = (await readStored(db, ['rules'])).rules.filter((r) => !r.locked).map((r) => r._id).slice(0, DAILY_CAP + 1);
    assert.equal(free.length, DAILY_CAP + 1);
    const results = [];
    for (const id of free) results.push(await createProposal(db, AGENT, update(id, { description: `fake ${id}` }), { digestKey: KEY }));
    assert.equal(results.filter((r) => r.ok).length, DAILY_CAP);
    assert.deepEqual(results.at(-1), { ok: false, code: 'limit' });
    // Another proposer has its own count.
    assert.equal((await createProposal(db, ADMIN, update(free.at(-1), { description: 'fake' }), { digestKey: KEY })).ok, true);
  });

  test(`the daily caps: ${DAILY_ATTEMPTS} attempts a day, refused ones included, taken before any check; local days`, async () => {
    // 2026-12-09 04:30 UTC is still 2026-12-08 in local time (UTC-5).
    const lateLocal = new Date('2026-12-09T04:30:00.000Z');
    const results = [];
    for (let i = 0; i < DAILY_ATTEMPTS; i += 1) results.push(await createProposal(db, AGENT, update('rule:send.secrets', { priority: i }), { digestKey: KEY, now: lateLocal, timeZone: 'America/Bogota' }));
    assert.ok(results.every((r) => r.code === 'locked-rule'));
    // The day's attempts are used up: even a good proposal is refused, before any check runs.
    const good = update('rule:wake.trivial', { priority: 645 });
    assert.deepEqual(await createProposal(db, AGENT, good, { digestKey: KEY, now: lateLocal, timeZone: 'America/Bogota' }), { ok: false, code: 'limit' });
    assert.deepEqual(await createProposal(db, AGENT, { ...good, collection: 'nothing' }, { digestKey: KEY, now: lateLocal, timeZone: 'America/Bogota' }), { ok: false, code: 'limit' });
    // Each counted attempt is audited once; the ones over the cap are not.
    assert.equal(await db.collection('ottismanager_audit').countDocuments({ type: 'proposal.create', outcome: 'failed', 'actor.tokenId': AGENT.tokenId }), DAILY_ATTEMPTS);
    const slots = await db.collection('ottismanager_proposal_attempts').find({}).toArray();
    assert.equal(slots.length, DAILY_ATTEMPTS);
    assert.ok(slots.every((s) => s._id.startsWith('token:fake-token-1:2026-12-08#')));
    // Local midnight (05:00 UTC): a new day.
    assert.equal((await createProposal(db, AGENT, good, { digestKey: KEY, now: new Date('2026-12-09T05:00:00.000Z'), timeZone: 'America/Bogota' })).ok, true);
    // Another proposer has its own attempts.
    assert.equal((await createProposal(db, ADMIN, update('rule:wake.named', { priority: 455 }), { digestKey: KEY, now: lateLocal, timeZone: 'America/Bogota' })).ok, true);
  });

  test('the token API over the same service: create, own list, own get; another token sees nothing', async () => {
    const token = (id) => ({ ok: true, token: { id, userId: 'fake-admin-1', kind: 'agent', scopes: ['policy:read', 'rules:propose'], role: 'admin', purpose: `fake ${id}` } });
    const api = (path, { method = 'GET', body, as = 'fake-token-1' } = {}) =>
      handleApi(
        new Request(`http://ottis-panel.localhost:4784${path}`, {
          method,
          headers: { authorization: `Bearer ottis_${'a'.repeat(64)}`, ...(body ? { 'content-type': 'application/json' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        }),
        { db: async () => db, checkToken: async () => token(as), digestKey: () => KEY },
      );
    const created = await api('/api/v1/proposals', { method: 'POST', body: update('rule:wake.trivial', { priority: 645 }) });
    assert.equal(created.status, 201);
    const view = await created.json();
    assert.equal(view.status, 'pending');
    assert.equal(view.by.tokenId, 'fake-token-1');
    assert.equal('baseDigest' in view || 'quota' in view, false);
    const again = await api('/api/v1/proposals', { method: 'POST', body: update('rule:wake.trivial', { priority: 640 }) });
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: 'conflict', code: 'open-exists' });
    const locked = await api('/api/v1/proposals', { method: 'POST', body: update('rule:send.secrets', { priority: 1 }) });
    assert.equal(locked.status, 422);
    assert.deepEqual(await locked.json(), { error: 'refused', code: 'locked-rule' });
    // A masked value read from the API and sent back is refused, never written over the real one.
    const chat = await (await api('/api/v1/policy/chats/chat:fake-team')).json();
    assert.match(chat.item.waIds[0], /•/);
    const copied = await api('/api/v1/proposals', { method: 'POST', body: { op: 'update', collection: 'chats', docId: 'chat:fake-team', change: { set: { waIds: chat.item.waIds } }, reason: 'fake reason' } });
    assert.equal(copied.status, 422);
    assert.deepEqual(await copied.json(), { error: 'refused', code: 'masked-value' });
    assert.equal((await (await api('/api/v1/proposals')).json()).total, 1);
    assert.equal((await api(`/api/v1/proposals/${view.id}`)).status, 200);
    assert.equal((await api(`/api/v1/proposals/${view.id}`, { as: 'fake-token-2' })).status, 404);
    assert.equal((await (await api('/api/v1/proposals', { as: 'fake-token-2' })).json()).total, 0);
    const page = await (await api('/api/v1/policy/rules?limit=5&offset=0')).json();
    assert.equal(page.items.length, 5);
    assert.equal(page.total, (await readStored(db, ['rules'])).rules.length);
    const one = await (await api('/api/v1/policy/rules/rule:wake.trivial')).json();
    assert.equal(one.item.updatedAt, STAMP);
    const excluded = await (await api('/api/v1/policy/persons/person:excluded-1')).json();
    assert.deepEqual(excluded.item, { _id: 'person:excluded-1', excluded: true });
    assert.equal((await api('/api/v1/policy/rules/rule:nothing')).status, 404);
  });
});

/** The roles (infra/mongo/init.js), checked as the real users once mongo-init has run with this init.js; skips otherwise. */
describe('proposal roles (ottis_test, as ottis_policy and ottis_panel)', { skip: !enabled && 'set OTTIS_TEST_DB=1 (pnpm test:db)' }, () => {
  let admin;
  let policy;
  let panel;
  let ready = null;

  before(async () => {
    const env = readEnv(ENV, ['OTTIS_MONGO_MIGRATE_PASSWORD', 'OTTIS_MONGO_POLICY_PASSWORD', 'OTTIS_MONGO_PANEL_PASSWORD']);
    admin = connect('ottis_migrate', env.OTTIS_MONGO_MIGRATE_PASSWORD);
    await admin.connect();
    const db = admin.db(TEST_DB);
    assert.equal(db.databaseName, 'ottis_test');
    await db.dropDatabase();
    await migrate(db);
    await storePolicy(db, ['rules']);
    await db.collection('ottismanager_proposals').insertOne({
      _id: 'proposal:20261208-rolecheck0',
      at: new Date(),
      expiresAt: new Date(),
      by: { kind: 'user', id: 'fake-admin-1' },
      op: 'update',
      collection: 'rules',
      docId: 'rule:wake.trivial',
      base: STAMP,
      baseDigest: null,
      change: { set: { priority: 645 } },
      reason: 'fake reason',
      review: {},
      status: 'pending',
    });
    if (!env.OTTIS_MONGO_POLICY_PASSWORD || env.OTTIS_MONGO_POLICY_PASSWORD.length < 16) {
      ready = 'OTTIS_MONGO_POLICY_PASSWORD is not in .env (and mongo-init has not created ottis_policy)';
      return;
    }
    try {
      policy = connect('ottis_policy', env.OTTIS_MONGO_POLICY_PASSWORD);
      await policy.connect();
      await policy.db(TEST_DB).collection('policy_applied').findOne({});
      panel = connect('ottis_panel', env.OTTIS_MONGO_PANEL_PASSWORD);
      await panel.connect();
      await panel.db(TEST_DB).collection('policy_applied').findOne({});
      await panel.db(TEST_DB).collection('ottismanager_proposal_attempts').findOne({});
    } catch {
      ready = 'ottis_policy cannot sign in, or ottis_policy or ottis_panel has an older role: run mongo-init again';
    }
  });

  after(async () => {
    await admin?.db(TEST_DB).dropDatabase();
    await Promise.all([admin?.close(), policy?.close(), panel?.close()]);
  });

  const unauthorized = (e) => e?.code === 13;

  test('ottis_policy: find, insert and update on the policy and its version; find and insert on the applied record; never remove; nothing else', async (t) => {
    if (ready) return t.skip(ready);
    const db = policy.db(TEST_DB);
    assert.ok(await db.collection('rules').findOne({ _id: 'rule:wake.trivial' }));
    assert.equal((await db.collection('rules').updateOne({ _id: 'rule:wake.trivial' }, { $set: { description: 'fake' } })).modifiedCount, 1);
    assert.equal((await db.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } })).modifiedCount, 1);
    await db.collection('policy_applied').insertOne({ _id: 'proposal:20261208-rolecheck0', at: new Date(), version: 1 });
    await assert.rejects(db.collection('policy_applied').updateOne({ _id: 'proposal:20261208-rolecheck0' }, { $set: { version: 2 } }), unauthorized);
    await assert.rejects(db.collection('policy_applied').deleteOne({ _id: 'proposal:20261208-rolecheck0' }), unauthorized);
    await assert.rejects(db.collection('rules').deleteOne({ _id: 'rule:wake.trivial' }), unauthorized);
    await assert.rejects(db.collection('policy_meta').deleteOne({ _id: 'version' }), unauthorized);
    await assert.rejects(db.collection('ottismanager_proposals').findOne({}), unauthorized);
    await assert.rejects(db.collection('ottismanager_audit').insertOne({ at: new Date() }), unauthorized);
    await assert.rejects(db.collection('rules').drop(), unauthorized);
  });

  test('ottis_panel: read the version and the applied record, move proposals through their statuses, never remove them, never write the policy', async (t) => {
    if (ready) return t.skip(ready);
    const db = panel.db(TEST_DB);
    assert.ok(await db.collection('policy_meta').findOne({ _id: 'version' }));
    await assert.rejects(db.collection('policy_meta').updateOne({ _id: 'version' }, { $inc: { n: 1 } }), unauthorized);
    await assert.rejects(db.collection('policy_applied').insertOne({ _id: 'proposal:20261208-rolecheck1', at: new Date(), version: 1 }), unauthorized);
    assert.equal((await db.collection('ottismanager_proposals').updateOne({ _id: 'proposal:20261208-rolecheck0' }, { $set: { status: 'withdrawn' } })).modifiedCount, 1);
    await assert.rejects(db.collection('ottismanager_proposals').deleteOne({ _id: 'proposal:20261208-rolecheck0' }), unauthorized);
    await db.collection('ottismanager_proposal_attempts').insertOne({ _id: 'user:fake-admin-1:2026-12-08#00', at: new Date() });
    await assert.rejects(db.collection('ottismanager_proposal_attempts').deleteOne({ _id: 'user:fake-admin-1:2026-12-08#00' }), unauthorized);
    await assert.rejects(db.collection('rules').updateOne({ _id: 'rule:wake.trivial' }, { $set: { priority: 1 } }), unauthorized);
  });
});
