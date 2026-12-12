// Panel: phone numbers and WhatsApp ids are masked everywhere by default.
// Fake numbers only: zero-padded digits; other country codes are joined at run time, so this file
// holds no real-looking number (tests/privacy.test.js).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { isMaskedId, maskDeep, maskId, maskPhone, maskWaId, resolveMaskedId, scrubText, setIdMaskKey } from '../../panel/lib/server/mask.ts';

const ph = (cc, rest) => `+${cc} ${rest}`;
const wa = (digits, suffix) => `${digits}@${suffix}`;

describe('maskPhone', () => {
  test('keeps the country code and the last 3 digits, in fixed groups', () => {
    assert.equal(maskPhone(ph('51', '000 000 001')), '+51 ••• ••• 001');
    assert.equal(maskPhone(ph('1', '000 000 0019')), '+1 ••• ••• 019');
    assert.equal(maskPhone(ph('44', '00 0000 0058')), '+44 ••• ••• 058');
    assert.equal(maskPhone(ph('7', '000 000 0012')), '+7 ••• ••• 012');
    assert.equal(maskPhone(ph('593', '00 000 0004')), '+593 ••• ••• 004');
  });

  test('the mask does not reveal the length', () => {
    assert.equal(maskPhone(ph('51', '000 000 001')).length, maskPhone(ph('51', '000 000 000 001')).length);
  });

  test('without a plus, too short, or not a string', () => {
    assert.equal(maskPhone('000000001'), '••• ••• 001');
    assert.equal(maskPhone('+51 12'), '•••');
    assert.equal(maskPhone(undefined), '•••');
    assert.equal(maskPhone({ $ne: 1 }), '•••');
  });
});

describe('maskWaId', () => {
  test('keeps the suffix and the last 3 digits', () => {
    assert.equal(maskWaId('00000000002@c.us'), '•••002@c.us');
    assert.equal(maskWaId('000000000000003@lid'), '•••003@lid');
    assert.equal(maskWaId('120363000000000001@g.us'), '•••001@g.us');
    assert.equal(maskWaId(wa(`${'0'.repeat(10)}1-${'0'.repeat(9)}7`, 'g.us')), '•••007@g.us');
    assert.equal(maskWaId('not an id'), '•••');
  });
});

describe('scrubText', () => {
  test('masks numbers and WhatsApp ids inside free text', () => {
    const out = scrubText(`Call ${ph('51', '000 000 001')} or write to 00000000002@c.us, or 000 000 001 / 0000000001.`);
    assert.ok(!/000 000 001|00000000002|0000000001/.test(out), out);
    assert.ok(out.includes('+51 ••• ••• 001'));
    assert.ok(out.includes('•••002@c.us'));
  });

  test('leaves dates, times, ids, versions and short numbers alone', () => {
    const text = 'grant:20261205-fake-route at 2026-12-05T10:00:00Z, chat:fake-family, rule:wake.trivial, v1.2.3, 22:00, 15 messages, 300 s';
    assert.equal(scrubText(text), text);
  });
});

describe('maskDeep', () => {
  test('masks phones and waIds fields by shape, scrubs every other string, keeps other values', () => {
    const at = new Date('2026-12-05T00:00:00Z');
    const out = maskDeep({
      _id: 'person:fake-owner',
      phones: ['+00 000 000 0002'],
      waIds: ['00000000002@c.us'],
      nested: { note: 'reach +00 000 000 0003', count: 3, ok: true, at },
      list: [{ phone: '+00 000 000 0004' }],
    });
    assert.deepEqual(out.phones, ['+000 ••• ••• 002']);
    assert.deepEqual(out.waIds, ['•••002@c.us']);
    assert.equal(out.nested.note, 'reach +000 ••• ••• 003');
    assert.equal(out.nested.count, 3);
    assert.ok(out.nested.at instanceof Date && out.nested.at.getTime() === at.getTime());
    assert.equal(out.list[0].phone, '+000 ••• ••• 004');
    assert.equal(out._id, 'person:fake-owner');
    assert.ok(!JSON.stringify(out).includes('0000002'));
  });
});

describe('masking twice', () => {
  test('is a no-op on masked values', () => {
    for (const v of ['+51 ••• ••• 001', '••• ••• 001', '•••']) assert.equal(maskPhone(v), v);
    for (const v of ['•••002@c.us', '•••001@g.us', '•••']) assert.equal(maskWaId(v), v);
    const once = maskDeep({ phones: ['+00 000 000 0002'], waIds: ['00000000002@c.us'], note: 'x +00 000 000 0003' });
    assert.deepEqual(maskDeep(once), once);
  });
});

describe('ids that carry a number', () => {
  setIdMaskKey(Buffer.alloc(32, 7));
  const TAG = /~[0-9a-f]{8}$/;

  test('a run of 7 or more digits is masked, separators allowed, with a keyed tag', () => {
    assert.match(maskId('person:0000000001'), /^person:•••001~[0-9a-f]{8}$/);
    assert.match(maskId('chat:00-000-000-001'), /^chat:•••001~[0-9a-f]{8}$/);
    assert.match(maskId('chat:fake-00.000.000.001-x'), /^chat:fake-•••001-x~[0-9a-f]{8}$/);
    assert.match(maskId('grant:20261205-0000000001'), /^grant:20261205-•••001~[0-9a-f]{8}$/);
  });

  test('short runs and dates are kept, so ordinary ids do not change', () => {
    for (const id of ['chat:fake-family', 'person:fake-000001', 'chat:fake-000-001', 'grant:20261205-fake-route', 'grant:20261205-1430', 'relay:20261205-001', 'rule:wake.trivial', 'settings:main', 'route:fake-family--fake-builder']) {
      assert.equal(maskId(id), id);
    }
  });

  test('unique (the tag), stable, idempotent', () => {
    const a = maskId('person:0000000001');
    const b = maskId('person:00000000001');
    assert.notEqual(a, b, 'same last digits, different ids');
    assert.equal(maskId('person:0000000001'), a);
    assert.equal(maskId(a), a);
    assert.equal(scrubText(a), a);
    assert.ok(isMaskedId(a) && !isMaskedId('person:fake-owner'));
  });

  test('the tag depends on the key (no unkeyed hash of a number)', () => {
    const a = maskId('person:0000000001');
    setIdMaskKey(Buffer.alloc(32, 8));
    const b = maskId('person:0000000001');
    setIdMaskKey(Buffer.alloc(32, 7));
    assert.notEqual(a.match(TAG)[0], b.match(TAG)[0]);
  });

  test('inside text and in maskDeep (pages, the RSC payload, alerts, audit)', () => {
    const out = scrubText('see person:0000000001 and chat:00-000-000-001, not grant:20261205-fake-route');
    assert.ok(!/0000000001|00-000-000-001/.test(out), out);
    assert.ok(out.includes('grant:20261205-fake-route'));
    const deep = maskDeep({ id: 'person:0000000001', chats: [{ personId: 'person:0000000001' }] });
    assert.equal(deep.id, deep.chats[0].personId, 'the same id masks the same way everywhere');
    assert.match(deep.id, TAG);
  });

  test('the server maps a masked id back, among the candidates only', () => {
    const ids = ['person:fake-owner', 'person:0000000001', 'person:00000000001'];
    assert.equal(resolveMaskedId(maskId('person:00000000001'), ids), 'person:00000000001');
    assert.equal(resolveMaskedId('person:fake-owner', ids), 'person:fake-owner');
    assert.equal(resolveMaskedId('person:•••001~00000000', ids), null);
  });
});
