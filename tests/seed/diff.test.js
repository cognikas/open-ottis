// The comparison with the database and the writes --write would send: owned fields only, runtime
// fields and insert-only collections never overwritten, restrictive values never relaxed, nothing
// deleted. Fake documents only, no database.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { INSERT_ONLY, RUNTIME_FIELDS, SEED_OWNED, compareWithStored, fieldDiff, mergeState, sameDoc, sameWrites, wideningPaths, writeOps } from '../../seed/index.js';
import { NOW, byId, plan } from './helpers.js';

const OLD = '2026-12-01T12:00:00.000Z';
const LATER = '2026-12-06T10:00:00.000Z';
const ENTITY = { chats: 'chat', persons: 'person', sessions: 'session', routes: 'route', grants: 'grant', rules: 'rule', relays: 'relay', settings: 'settings' };

/** The planned docs as if already stored (timestamps aside). */
function storedCopy(docs) {
  const stored = structuredClone(docs);
  for (const list of Object.values(stored)) for (const d of list) for (const k of ['createdAt', 'updatedAt']) if (k in d) d[k] = OLD;
  return stored;
}
const allOps = (ops) => Object.values(ops).flat();

describe('seed: fields the seed owns', () => {
  test('every schema field is seed-owned, runtime or a timestamp; insert-only collections own none', () => {
    for (const [coll, entity] of Object.entries(ENTITY)) {
      const schema = JSON.parse(readFileSync(new URL(`../../model/${entity}.schema.json`, import.meta.url), 'utf8'));
      const fields = Object.keys(schema.properties).filter((k) => !['_id', 'createdAt', 'updatedAt'].includes(k)).sort();
      if (INSERT_ONLY.includes(coll)) assert.deepEqual(SEED_OWNED[coll], [], coll);
      else assert.deepEqual([...SEED_OWNED[coll], ...RUNTIME_FIELDS[coll]].sort(), fields, coll);
      for (const f of RUNTIME_FIELDS[coll]) assert.ok(fields.includes(f), `${coll}.${f}`);
    }
    assert.deepEqual([...INSERT_ONLY].sort(), ['grants', 'relays', 'routes']);
  });
});

describe('seed: compare with the database', () => {
  test('an empty database: everything is new and inserted with $setOnInsert', () => {
    const p = plan();
    const c = compareWithStored(p.docs, {});
    const ops = writeOps(c, LATER);
    for (const [coll, list] of Object.entries(p.docs)) {
      assert.equal(c[coll].new.length, list.length);
      assert.deepEqual([c[coll].changed, c[coll].kept, c[coll].unchanged, c[coll].stale, c[coll].owned], [[], [], [], [], []]);
      assert.equal(ops[coll].length, list.length);
      for (const op of ops[coll]) {
        assert.deepEqual(Object.keys(op.update), ['$setOnInsert']);
        assert.equal(op.upsert, true);
        assert.deepEqual(op.filter, { _id: op.id });
      }
    }
  });

  test('a re-run of the same plan is unchanged, whatever the timestamps: no writes', () => {
    const p = plan();
    const c = compareWithStored(p.docs, storedCopy(p.docs));
    for (const [coll, list] of Object.entries(p.docs)) assert.equal(c[coll].unchanged.length, list.length, coll);
    assert.deepEqual(allOps(writeOps(c, LATER)), []);
  });

  test('grants, routes and relays are insert-only: a stored one that differs is kept, never overwritten', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    stored.grants[0].status = 'revoked';
    stored.grants[0].revokedAt = OLD;
    stored.grants[1].by.words = 'what the database says';
    stored.routes[0].status = 'closed';
    stored.relays[0].status = 'done';
    stored.relays[0].decision = { verdict: 'allow' };
    const c = compareWithStored(p.docs, stored);
    assert.deepEqual(c.grants.kept.map((k) => k.doc._id), [stored.grants[0]._id, stored.grants[1]._id]);
    assert.deepEqual(c.routes.kept.map((k) => k.doc._id), [stored.routes[0]._id]);
    assert.deepEqual(c.relays.kept.map((k) => k.doc._id), [stored.relays[0]._id]);
    for (const coll of INSERT_ONLY) assert.deepEqual(c[coll].changed, [], coll);
    assert.deepEqual(allOps(writeOps(c, LATER)), []);
    const merged = mergeState(stored, c, LATER);
    assert.equal(byId(merged.grants, stored.grants[0]._id).status, 'revoked');
    assert.equal(byId(merged.relays, stored.relays[0]._id).status, 'done');
  });

  test('runtime fields are never overwritten (verified, lastSeenAt, enabled)', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    const s = byId(stored.sessions, 'session:fake-builder');
    s.verified = { method: 'hmac-code', at: OLD };
    s.lastSeenAt = OLD;
    delete byId(stored.sessions, 'session:fake-reader').verified;
    byId(stored.sessions, 'session:fake-reader').verified = { method: 'hmac-code', at: OLD };
    byId(stored.rules, 'rule:wake.trivial').enabled = false;
    delete byId(stored.persons, 'person:fake-friend').verified;
    const c = compareWithStored(p.docs, stored);
    assert.equal(c.sessions.changed.length + c.rules.changed.length + c.persons.changed.length, 0);
    assert.deepEqual(allOps(writeOps(c, LATER)), []);
  });

  test('changed documents: $set of the owned fields that differ, $unset of those gone, updatedAt; createdAt kept', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    const team = byId(stored.chats, 'chat:fake-team');
    team.kind = 'something else';
    team.signature = 'ottis';
    team.lastNote = 'not a seed field';
    const c = compareWithStored(p.docs, stored);
    assert.equal(c.chats.changed.length, 1);
    assert.deepEqual(c.chats.changed[0].diff.map((d) => d.path), ['kind', 'signature']);
    const [op] = writeOps(c, LATER).chats;
    assert.deepEqual(op, { id: 'chat:fake-team', filter: { _id: 'chat:fake-team', updatedAt: OLD }, update: { $set: { kind: 'work group', updatedAt: LATER }, $unset: { signature: '' } }, upsert: false });
    const after = byId(mergeState(stored, c, LATER).chats, 'chat:fake-team');
    assert.deepEqual([after.kind, after.signature, after.lastNote, after.createdAt, after.updatedAt], ['work group', undefined, 'not a seed field', OLD, LATER]);
  });

  test('a restrictive value already stored is never relaxed', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    const friend = byId(stored.chats, 'chat:fake-friend');
    friend.noLeak = true;
    friend.replyPolicy = 'ask-first';
    friend.monitoring.watchOnly = true;
    byId(stored.persons, 'person:fake-stranger').doNotContact = true;
    byId(stored.persons, 'person:fake-partner').excluded = true;
    const c = compareWithStored(p.docs, stored);
    assert.equal(c.chats.changed.length + c.persons.changed.length, 0, 'the plan would relax them; nothing to write');
    assert.deepEqual(allOps(writeOps(c, LATER)), []);
  });

  test('an update that widens access is flagged (and blocks --write)', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    byId(stored.chats, 'chat:fake-team').monitoring.mode = 'off';
    byId(stored.sessions, 'session:fake-reader').trust = 'external';
    const c = compareWithStored(p.docs, stored);
    assert.deepEqual(c.chats.changed[0].widening, ['monitoring.mode']);
    assert.deepEqual(c.sessions.changed[0].widening, ['trust']);
  });

  test('a changed document is matched by the updatedAt that was read, or by its absence', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    const team = byId(stored.chats, 'chat:fake-team');
    team.kind = 'other';
    delete team.updatedAt;
    const [op] = writeOps(compareWithStored(p.docs, stored), LATER).chats;
    assert.deepEqual(op.filter, { _id: 'chat:fake-team', updatedAt: { $exists: false } });
  });

  test('sameWrites: key order does not matter, values and Dates do', () => {
    assert.equal(sameWrites({ a: [{ x: 1, y: 2 }] }, { a: [{ y: 2, x: 1 }] }), true);
    assert.equal(sameWrites({ a: [{ x: 1 }] }, { a: [{ x: 2 }] }), false);
    assert.equal(sameWrites({ at: new Date(OLD) }, { at: new Date(OLD) }), true);
    assert.equal(sameWrites({ at: new Date(OLD) }, { at: new Date(LATER) }), false, 'two Dates are not equal just because they have no keys');
    assert.equal(sameDoc({ a: new Date(OLD) }, { a: new Date(LATER) }), false);
  });
  test('stale documents are reported and never written or deleted; migrate-owned ids are not stale', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    stored.chats.push({ ...structuredClone(stored.chats[0]), _id: 'chat:gone-chat' });
    stored.grants.push({ ...structuredClone(stored.grants[0]), _id: 'grant:20261101-gone' });
    stored.rules.push({ _id: 'rule:fake.locked', locked: true });
    const c = compareWithStored(p.docs, stored, { owned: new Set(['rule:fake.locked']) });
    assert.deepEqual(c.chats.stale, ['chat:gone-chat']);
    assert.deepEqual(c.grants.stale, ['grant:20261101-gone']);
    assert.deepEqual(c.rules.owned, ['rule:fake.locked']);
    const ops = allOps(writeOps(c, LATER));
    assert.ok(!ops.some((o) => ['chat:gone-chat', 'grant:20261101-gone', 'rule:fake.locked'].includes(o.id)));
    assert.ok(ops.every((o) => !('$unset' in o.update) || !Object.keys(o.update.$unset).includes('_id')));
    const merged = mergeState(stored, c, LATER);
    assert.ok(byId(merged.chats, 'chat:gone-chat'), 'still there after the write');
  });

  test('fieldDiff and sameDoc', () => {
    assert.equal(sameDoc({ a: 1, b: { c: 2 }, updatedAt: 'x' }, { b: { c: 2 }, a: 1, updatedAt: 'y' }), true);
    assert.deepEqual(fieldDiff({ a: [1, 2], b: 1 }, { a: [1, 3], c: 2 }), [
      { path: 'a[1]', before: 2, after: 3 },
      { path: 'b', before: 1, after: undefined },
      { path: 'c', before: undefined, after: 2 },
    ]);
    assert.deepEqual(fieldDiff({ a: [1] }, { a: [1, 2] }), [{ path: 'a', before: [1], after: [1, 2] }]);
    assert.equal(NOW < LATER, true);
  });
});

describe('seed: changes that widen access', () => {
  const rule = (o = {}) => ({ _id: 'rule:x', action: 'reply', priority: 50, effect: 'deny', when: { all: [{ path: 'a', eq: 1 }] }, reason: 'r', ...o });

  test('a weaker deny is widening: a changed filter, another action, a lower priority, a softer effect', () => {
    assert.deepEqual(wideningPaths('rules', rule(), rule({ when: { all: [{ path: 'a', eq: 1 }, { path: 'b', eq: 2 }] } })), ['when']);
    assert.deepEqual(wideningPaths('rules', rule(), rule({ action: 'send' })), ['action']);
    assert.deepEqual(wideningPaths('rules', rule(), rule({ priority: 10 })), ['priority']);
    assert.deepEqual(wideningPaths('rules', rule(), rule({ effect: 'ask' })), ['effect']);
    assert.deepEqual(wideningPaths('rules', rule({ effect: 'ask' }), rule({ effect: 'allow' })), ['effect']);
  });

  test('a stronger deny is not widening', () => {
    assert.deepEqual(wideningPaths('rules', rule(), rule({ priority: 90 })), []);
    assert.deepEqual(wideningPaths('rules', rule({ effect: 'allow' }), rule({ effect: 'deny' })), []);
    assert.deepEqual(wideningPaths('rules', rule(), rule({ reason: 'another reason' })), []);
  });

  test('allow and ask rules: any priority move, obligations dropped, locked lost', () => {
    const allow = (o) => rule({ effect: 'allow', obligations: [{ kind: 'notify-carlos' }], ...o });
    assert.deepEqual(wideningPaths('rules', allow(), allow({ priority: 60 })), ['priority']);
    assert.deepEqual(wideningPaths('rules', allow(), allow({ priority: 40 })), ['priority'], 'another allow with fewer obligations may now win');
    assert.deepEqual(wideningPaths('rules', rule({ effect: 'ask' }), rule({ effect: 'ask', priority: 40 })), ['priority']);
    assert.deepEqual(wideningPaths('rules', rule({ effect: 'ask' }), rule({ effect: 'ask', priority: 60 })), ['priority']);
    assert.deepEqual(wideningPaths('rules', allow(), allow({ obligations: [] })), ['obligations']);
    assert.deepEqual(wideningPaths('rules', allow(), allow({ obligations: [{ kind: 'notify-carlos' }, { kind: 'hold' }] })), []);
    assert.deepEqual(wideningPaths('rules', rule({ locked: true }), rule({ locked: false })), ['locked']);
  });

  test('sessions: a new name or alias, or a move to or from ottis, is widening; renaming to a known alias is not', () => {
    const s = (o) => ({ _id: 'session:x', name: 'reader', aliases: ['old-reader'], kind: 'claude-code', trust: 'internal-session', ...o });
    assert.deepEqual(wideningPaths('sessions', s(), s({ aliases: ['old-reader', 'new-alias'] })), ['aliases']);
    assert.deepEqual(wideningPaths('sessions', s(), s({ name: 'writer' })), ['name']);
    assert.deepEqual(wideningPaths('sessions', s(), s({ name: 'old-reader', aliases: ['reader'] })), []);
    assert.deepEqual(wideningPaths('sessions', s(), s({ aliases: [] })), []);
    assert.deepEqual(wideningPaths('sessions', s(), s({ kind: 'ottis' })), ['kind']);
    assert.deepEqual(wideningPaths('sessions', s({ kind: 'ottis' }), s()), ['kind']);
    assert.deepEqual(wideningPaths('sessions', s(), s({ kind: 'agent' })), [], 'only ottis is read');
  });

  const chat = (o = {}, m = {}) => ({ _id: 'chat:x', waIds: ['w1', 'w2'], personId: 'person:a', ...o, monitoring: { mode: 'address-gated', grantId: 'grant:a', watchOnly: false, triage: 'enforce', ...m } });

  test('chats: another person is widening, also from none (its id feeds the grant lookup)', () => {
    assert.deepEqual(wideningPaths('chats', chat(), chat({ personId: 'person:b' })), ['personId']);
    assert.deepEqual(wideningPaths('chats', chat(), chat({ personId: undefined })), ['personId']);
    assert.deepEqual(wideningPaths('chats', chat({ personId: undefined }), chat()), ['personId']);
  });

  test('chats: a granted mode on another grant, carlos, softer triage, a wider rate cap, any change of ids', () => {
    assert.deepEqual(wideningPaths('chats', chat(), chat({}, { grantId: 'grant:b' })), ['monitoring.grantId']);
    assert.deepEqual(wideningPaths('chats', chat({}, { mode: 'off' }), chat({}, { mode: 'off', grantId: 'grant:b' })), []);
    assert.deepEqual(wideningPaths('chats', chat({}, { mode: 'pass-all' }), chat({}, { mode: 'carlos', grantId: undefined })), ['monitoring.mode']);
    assert.deepEqual(wideningPaths('chats', chat(), chat({}, { triage: 'shadow' })), ['monitoring.triage']);
    assert.deepEqual(wideningPaths('chats', chat({}, { triage: 'off' }), chat({}, { triage: 'enforce' })), []);
    const cap = { chatMax: 5, senderMax: 2, windowSec: 60, exemptFromGlobal: false };
    assert.deepEqual(wideningPaths('chats', chat({}, { rateCap: cap }), chat({}, { rateCap: { ...cap, chatMax: 6 } })), ['monitoring.rateCap']);
    assert.deepEqual(wideningPaths('chats', chat({}, { rateCap: cap }), chat({}, { rateCap: { ...cap, windowSec: 30 } })), ['monitoring.rateCap']);
    assert.deepEqual(wideningPaths('chats', chat({}, { rateCap: cap }), chat({}, { rateCap: { ...cap, exemptFromGlobal: true } })), ['monitoring.rateCap']);
    assert.deepEqual(wideningPaths('chats', chat({}, { rateCap: cap }), chat()), ['monitoring.rateCap']);
    assert.deepEqual(wideningPaths('chats', chat(), chat({}, { rateCap: cap })), [], 'a new cap only narrows');
    assert.deepEqual(wideningPaths('chats', chat({}, { rateCap: cap }), chat({}, { rateCap: { ...cap, chatMax: 4 } })), []);
    assert.deepEqual(wideningPaths('chats', chat(), chat({ waIds: ['w1'] })), ['waIds']);
    assert.deepEqual(wideningPaths('chats', chat(), chat({ waIds: ['w2', 'w1'] })), []);
  });

  test('persons: a new id, or an id dropped from an excluded or do-not-contact person', () => {
    const p = (o) => ({ _id: 'person:x', waIds: ['w1', 'w2'], trust: 'external', ...o });
    assert.deepEqual(wideningPaths('persons', p(), p({ waIds: ['w1', 'w2', 'w3'] })), ['waIds']);
    assert.deepEqual(wideningPaths('persons', p(), p({ waIds: ['w1'] })), []);
    assert.deepEqual(wideningPaths('persons', p({ excluded: true }), p({ excluded: true, waIds: ['w1'] })), ['waIds']);
    assert.deepEqual(wideningPaths('persons', p({ doNotContact: true }), p({ doNotContact: true, waIds: ['w2'] })), ['waIds']);
  });

  test('settings: any change but guidance', () => {
    const st = (o) => ({ _id: 'settings:main', timezone: 'America/Bogota', limits: { a: 1 }, guidance: 'g', ...o });
    assert.deepEqual(wideningPaths('settings', st(), st({ timezone: 'UTC' })), ['timezone']);
    assert.deepEqual(wideningPaths('settings', st(), st({ limits: { a: 2 } })), ['limits']);
    assert.deepEqual(wideningPaths('settings', st(), st({ guidance: 'other text' })), []);
  });

  test('a new alias in a planned session blocks the write through compareWithStored', () => {
    const p = plan();
    const stored = storedCopy(p.docs);
    const reader = byId(stored.sessions, 'session:fake-reader');
    const planned = byId(p.docs.sessions, 'session:fake-reader');
    planned.aliases = [...(planned.aliases ?? []), 'fake-new-alias'];
    reader.aliases = reader.aliases?.filter((a) => a !== 'fake-new-alias');
    const c = compareWithStored(p.docs, stored);
    assert.deepEqual(c.sessions.changed.map((x) => x.widening), [['aliases']]);
  });
});
