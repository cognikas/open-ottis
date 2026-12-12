// Who wrote a message relayed to a session is masked as the panel masks a number (maskPhone), from one place
// (tools/session/sender.ts): send.ts and inbox.ts agree, and a WhatsApp id is never shown. Fake numbers only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { maskPhone } from '../../panel/lib/server/mask.ts';
import { MASKED_NUMBER, maskNumber, senderLabel, senderShown } from '../../tools/session/sender.ts';
import { buildDirectory } from '../../rules/index.js';
import { sendPolicyDocs } from './send-helpers.js';

const fake = (n) => '0'.repeat(n - 3) + '123';

describe('the masked number (B10 review 19)', () => {
  test('the same as the panel’s maskPhone for a number without "+", for every length', () => {
    for (let n = 1; n <= 20; n++) {
      const digits = fake(Math.max(n, 3)).slice(-n);
      const panel = maskPhone(digits);
      const tools = maskNumber(digits);
      if (n >= 7) assert.equal(tools, panel, `${n} digits`);
      else assert.deepEqual([tools, panel], [null, '•••'], `${n} digits: no number to show`);
    }
    assert.equal(maskNumber('000-000-0123'), maskPhone('000-000-0123'), 'separators are not digits');
  });

  test('what senderLabel writes is what senderShown takes; anything else is a name or Unknown sender', () => {
    const dir = buildDirectory(sendPolicyDocs());
    const label = senderLabel(dir, { sender: `${fake(12)}@lid`, fromMe: false });
    assert.match(label, MASKED_NUMBER);
    assert.equal(label, '••• ••• 123');
    assert.equal(senderShown(label), label);
    assert.equal(senderShown('Fake Partner'), 'Fake Partner');
    assert.equal(senderShown(`${fake(12)}@lid`), 'Unknown sender', 'never a WhatsApp id');
    assert.equal(senderShown(null), 'Unknown sender');
  });
});
