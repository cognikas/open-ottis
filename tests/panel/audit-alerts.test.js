// Panel: audit lines and alerts never carry passwords, tokens, TOTP codes or phone numbers (A09); alerts carry an event type, a time and ids only.
// The login backoff (A07).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { audit, auditDocument, auditTokenUse, AuditUnavailable, sanitizeMeta, subjectHash, AUDIT_TYPES } from '../../panel/lib/server/audit.ts';
import { alertIds, toAlert, ALERT_TYPES } from '../../panel/lib/server/alerts.ts';
import { loginBackoffMs } from '../../panel/lib/server/auth.ts';

describe('audit documents', () => {
  test('secret-like keys are dropped, numbers masked, operators refused', () => {
    const m = sanitizeMeta({
      password: 'correct horse battery',
      token: 'ottis_abc',
      code: '123456',
      backupCodes: ['a', 'b'],
      phone: '+00 000 000 0002',
      note: 'asked from +00 000 000 0003',
      $where: 'x',
      kind: 'personal',
      nested: { apiKey: 'k', count: 2 },
    });
    assert.deepEqual(Object.keys(m).sort(), ['kind', 'nested', 'note']);
    assert.equal(m.note, 'asked from +000 ••• ••• 003');
    assert.deepEqual(m.nested, { count: 2 });
  });

  test('strings are capped and depth is limited', () => {
    assert.equal(sanitizeMeta('x'.repeat(1000)).length, 200);
    assert.equal(sanitizeMeta({ a: { b: { c: { d: { e: 1 } } } } }).a.b.c.d, '[depth]');
  });

  test('a document has a time, a type, an outcome and only sanitized parts', () => {
    const d = auditDocument({ type: 'token.create', outcome: 'ok', actor: { userId: 'u1', role: 'admin' }, target: { kind: 'token', id: 't1' }, meta: { secret: 's', kind: 'agent' } }, new Date(0));
    assert.deepEqual(d, { at: new Date(0), type: 'token.create', outcome: 'ok', actor: { userId: 'u1', role: 'admin' }, target: { kind: 'token', id: 't1' }, meta: { kind: 'agent' } });
  });

  test('the event types cover what A09 asks for', () => {
    for (const t of ['auth.login.ok', 'auth.login.failed', 'auth.2fa.enroll', 'user.role', 'user.create', 'user.ban', 'session.revoke', 'token.create', 'token.use', 'token.revoke', 'token.killswitch', 'phone.reveal', 'access.denied', 'policy.load.failed']) {
      assert.ok(AUDIT_TYPES.includes(t), t);
    }
  });

  test('login names are stored as a keyed hash, the same for the same name', () => {
    const a = subjectHash('k'.repeat(88), 'Admin@Example.test ');
    assert.equal(a, subjectHash('k'.repeat(88), 'admin@example.test'));
    assert.notEqual(a, subjectHash('j'.repeat(88), 'admin@example.test'));
    assert.ok(!a.includes('admin'));
  });
});

describe('alerts', () => {
  test('only id fields with id-shaped values travel', () => {
    const ids = alertIds({ userId: 'u1', tokenId: 't1', count: 5, name: 'Fake Person', phone: '+00 000 000 0002', email: 'a@b.c', subject: 'has spaces in it', role: 'admin' });
    assert.deepEqual(ids, { userId: 'u1', tokenId: 't1', count: 5, role: 'admin' });
  });

  test('a stored alert becomes {id, type, severity, at, ids}; unknown types are dropped', () => {
    const at = new Date('2026-12-05T10:00:00Z');
    assert.deepEqual(toAlert({ _id: 'a1', type: 'token.killswitch', at, ids: { userId: 'u1', name: 'x' } }), { id: 'a1', type: 'token.killswitch', severity: 'critical', at: at.toISOString(), ids: { userId: 'u1' } });
    assert.equal(toAlert({ _id: 'a2', type: 'something.else', at }), null);
    assert.equal(toAlert({ _id: 'a3', type: 'token.created', at: 'yesterday' }), null);
  });

  test('the alert types are the ones the brief lists', () => {
    assert.deepEqual(Object.keys(ALERT_TYPES).sort(), [
      'auth.failed-burst',
      'auth.superadmin-login',
      'box.paused',
      'box.resumed',
      'ottis.stop-switch',
      'policy.load-failed',
      'proposal.created',
      'proposal.refused',
      'proposal.widening-applied',
      'token.created',
      'token.killswitch',
      'token.loop-expiring',
      'token.revoked',
      'tools.approval-waiting',
      'tools.audit-failed',
      'tools.hold-expired',
      'tools.lease-expired',
      'tools.no-event',
      'tools.policy-unavailable',
      'tools.reminder-lost',
      'tools.send-unknown',
      'tools.token-denied-burst',
      'user.2fa-reset',
      'user.carlos-sessions-revoked',
      'user.role-changed',
    ]);
  });
});

describe('login backoff', () => {
  test('nothing for 2 failures, then 2 s doubling, capped at 15 minutes', () => {
    assert.equal(loginBackoffMs(0), 0);
    assert.equal(loginBackoffMs(2), 0);
    assert.equal(loginBackoffMs(3), 2000);
    assert.equal(loginBackoffMs(4), 4000);
    assert.equal(loginBackoffMs(8), 64_000);
    assert.equal(loginBackoffMs(30), 15 * 60 * 1000);
    assert.equal(loginBackoffMs(Number.NaN), 0);
  });
});

describe('audit as a control', () => {
  const failing = { collection: () => ({ insertOne: async () => { throw Object.assign(new Error('down'), { name: 'MongoNetworkError' }); } }) };
  const quiet = (fn) => async () => {
    const err = console.error;
    console.error = () => undefined;
    try {
      await fn();
    } finally {
      console.error = err;
    }
  };

  test('a required audit entry that cannot be written throws (the reveal is refused)', quiet(async () => {
    await assert.rejects(audit(failing, { type: 'phone.reveal', outcome: 'ok' }, { required: true }), (e) => e instanceof AuditUnavailable);
    await audit(failing, { type: 'auth.logout', outcome: 'ok' }); // best effort elsewhere: no throw
  }));

  test('token use: insert only, one entry per token per minute, a repeat is not an error', quiet(async () => {
    const docs = [];
    const db = {
      collection: () => ({
        insertOne: async (d) => {
          if (docs.some((x) => x._id === d._id)) throw Object.assign(new Error('dup'), { code: 11000 });
          docs.push(d);
        },
        updateOne: async () => assert.fail('the panel may not update audit entries'),
      }),
    };
    const at = new Date('2026-12-05T10:00:30Z');
    await auditTokenUse(db, { id: 't1', userId: 'u1', kind: 'agent' }, 'engine:ask', at);
    await auditTokenUse(db, { id: 't1', userId: 'u1', kind: 'agent' }, 'engine:ask', new Date('2026-12-05T10:00:50Z'));
    await auditTokenUse(db, { id: 't1', userId: 'u1', kind: 'agent' }, 'engine:ask', new Date('2026-12-05T10:01:10Z'));
    assert.equal(docs.length, 2);
    assert.equal(docs[0].type, 'token.use');
    assert.deepEqual(docs[0].actor, { userId: 'u1', tokenId: 't1' });
  }));

  test('ids that carry a number are masked in audit targets and alert ids', () => {
    const doc = auditDocument({ type: 'phone.reveal', outcome: 'ok', target: { kind: 'person', id: 'person:0000000001' } });
    assert.match(doc.target.id, /^person:•••001~[0-9a-f]{8}$/);
    const ids = alertIds({ subject: 'person:0000000001', userId: 'u1' });
    assert.match(String(ids.subject), /^person:•••001~[0-9a-f]{8}$/);
  });
});
