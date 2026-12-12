// The send content checks: the secrets detector (true in doubt), no-leak, the English check, the name match the
// recipient guard uses, and the next local time a hold waits for. Card and code shapes are built at run time from
// parts, so no long digit run sits in this file. Fake data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldName, hasSecrets, isEnglish, leakOf, luhn, namesIn, textHash } from '../../tools/handlers/content.ts';
import { nextLocal } from '../../tools/handlers/facts.ts';

/** A digit string that passes Luhn: `body` plus its check digit. */
function luhnNumber(body) {
  for (let d = 0; d <= 9; d++) if (luhn(`${body}${d}`)) return `${body}${d}`;
  throw new Error('unreachable');
}
const groups = (s, n = 4) => s.match(new RegExp(`.{1,${n}}`, 'g')).join(' ');
const digits = (n, from = 3) => Array.from({ length: n }, (_, i) => String((from + i * 7) % 10)).join('');

test('secrets: codes near OTP or password words, in English and Spanish', () => {
  const code = digits(6);
  assert.equal(hasSecrets(`Your verification code is ${code}`), true);
  assert.equal(hasSecrets(`tu código es ${code}, no lo compartas`), true);
  assert.equal(hasSecrets('la contraseña: Abc123xyz'), true);
  assert.equal(hasSecrets(`PIN ${digits(4)}`), true);
  // A number far from any such word, or such a word with no code: not a secret.
  assert.equal(hasSecrets(`The code review is done. ${'Nothing else to add here, the meeting is long over. '.repeat(2)}See you at ${digits(4)}.`), false);
  assert.equal(hasSecrets('Send me the password policy document, please.'), false);
});

test('secrets: card numbers that pass Luhn, account shapes, long runs (in doubt)', () => {
  const card = luhnNumber(`4${digits(14, 1)}`);
  assert.equal(card.length, 16);
  assert.equal(hasSecrets(`card ${groups(card)}`), true);
  assert.equal(hasSecrets(`pay with ${card.slice(0, 8)}-${card.slice(8)}`), true);
  // Fourteen digits or more that fail Luhn: an account, in doubt.
  const noLuhn = `${card.slice(0, 15)}${(Number(card[15]) + 1) % 10}`;
  assert.equal(luhn(noLuhn), false);
  assert.equal(hasSecrets(`ref ${noLuhn}`), true);
  // An account number named as one.
  assert.equal(hasSecrets(`mi cuenta es ${digits(3)}-${digits(8, 2)}`), true);
  assert.equal(hasSecrets(`IBAN ES${digits(2)} ${groups(digits(20, 5))}`), true);
  // A phone-length number in a plain sentence is not a secret here (no-leak handles phones).
  assert.equal(hasSecrets(`call me at ${digits(3)} ${digits(3, 4)} ${digits(3, 5)}`), false);
});

test('secrets: key and token shapes', () => {
  const mixed = 'aB3'.repeat(10);
  assert.equal(hasSecrets(`sk-${mixed}`), true);
  assert.equal(hasSecrets(`ghp_${mixed}`), true);
  assert.equal(hasSecrets(`token ${mixed}`), true);
  assert.equal(hasSecrets(['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'c2lnbmF0dXJlZmFrZQ'].join('.')), true);
  assert.equal(hasSecrets(`-----BEGIN RSA PRIVATE KEY-----`), true);
  assert.equal(hasSecrets(`${'ab12'.repeat(10)}`), true, '40 hex characters');
  // A slug of words with a date has no upper case: not random.
  assert.equal(hasSecrets('see https://example.test/news/2026-12-09-the-fake-team-meeting-notes'), false);
  assert.equal(hasSecrets('Dinner at 8, bring the fake cake.'), false);
});

test('no-leak: phone shapes, emails, and names of other chats or people', () => {
  const names = { all: ['Fake Client DM', 'Fake Client', 'Fake Partner', 'Fake Group', 'Fake Owner'], allowed: ['Fake Client DM', 'Fake Client', 'Fake Owner', 'Ottis'] };
  assert.equal(leakOf('The invoice is ready.', names), null);
  assert.equal(leakOf('Fake Owner says hi, Fake Client.', names), null);
  assert.equal(leakOf(`call ${digits(3)} ${digits(3, 2)} ${digits(3, 6)}`, names), 'phone');
  assert.equal(leakOf('write to someone@example.test', names), 'email');
  assert.equal(leakOf('Fake Partner asked about it', names), 'name');
  assert.equal(leakOf('the fake group meets at noon', names), 'name', 'case ignored');
});

test('English: stopwords decide; a short line without them passes only without Spanish marks', () => {
  assert.equal(isEnglish('The fake meeting is moved to Friday, please confirm.'), true);
  assert.equal(isEnglish('La reunión se movió al viernes, por favor confirma.'), false);
  assert.equal(isEnglish('Reminder: fake dentist'), true);
  assert.equal(isEnglish('Mañana temprano'), false);
  assert.equal(isEnglish(''), false);
});

test('names: accents and case are ignored, and only whole words match', () => {
  assert.equal(foldName('José-Luis  PÉREZ'), 'jose luis perez');
  assert.equal(namesIn('dile a josé luis pérez que sí', 'Jose Luis Perez'), true);
  assert.equal(namesIn('tell Fake Group-two', 'Fake Group'), true);
  assert.equal(namesIn('banana', 'Ana'), false);
  assert.equal(namesIn('anything', ''), false);
});

test('textHash: the same text, trimmed and NFC, is the same hash', () => {
  assert.equal(textHash(' Hola, José '), textHash('Hola, José'));
  assert.notEqual(textHash('Hola'), textHash('hola'));
});

test("nextLocal: the next 08:00 in the settings' zone, strictly after now", () => {
  const dir = { settings: { timezone: 'America/Bogota' } };
  // 23:00 local time on the 9th is 04:00Z on the 10th: next 08:00 local time is 13:00Z on the 10th.
  assert.equal(nextLocal(new Date('2026-12-10T04:00:00Z'), '08:00', dir).toISOString(), '2026-12-10T13:00:00.000Z');
  // 07:00 local time: the same morning.
  assert.equal(nextLocal(new Date('2026-12-10T12:00:00Z'), '08:00', dir).toISOString(), '2026-12-10T13:00:00.000Z');
  // 08:00 exactly: the next day.
  assert.equal(nextLocal(new Date('2026-12-10T13:00:00Z'), '08:00', dir).toISOString(), '2026-12-11T13:00:00.000Z');
  assert.equal(nextLocal(new Date('2026-12-10T13:00:00Z'), '8am', dir), null);
});

// Digits in another script, built at run time from ASCII ones.
const inScript = (s, zero) => s.replace(/[0-9]/g, (c) => String.fromCodePoint(zero + Number(c)));
const ARABIC_INDIC = 0x660;
const DEVANAGARI = 0x966;
const FULL_WIDTH = 0xff10;

test('secrets: codes spaced, dashed or digit by digit, cards split by dots, slashes or lines, digits in any script', () => {
  const code = digits(6, 4);
  const [a, b] = [code.slice(0, 3), code.slice(3)];
  for (const text of [
    `Your verification code is ${a} ${b}`,
    `Your verification code is ${a}-${b}`,
    `Your code is ${code.split('').join(' ')}`,
    `Your verification code:\n${code}`,
    `Your verification code is ${inScript(code, ARABIC_INDIC)}`,
    `Tu código es ${inScript(code, DEVANAGARI)}`,
    `Your verification code is ${inScript(code, FULL_WIDTH)}`,
    `Your verification code for the fake customer portal login today is ${code}`,
  ])
    assert.equal(hasSecrets(text), true, text);
  const card = luhnNumber(`4${digits(14, 1)}`);
  for (const sep of ['.', '/', '\n', ' / ']) assert.equal(hasSecrets(`card ${card.match(/.{1,4}/g).join(sep)}`), true, JSON.stringify(sep));
  assert.equal(hasSecrets(inScript(card, ARABIC_INDIC)), true);
  for (const text of ['The fake meeting is on 2026-12-09 at 10:30.', 'It costs 40.50 soles.', 'Room 12, floor 3.']) assert.equal(hasSecrets(text), false, text);
});

test('no-leak: seven digits anywhere in any script, a full-width @, any 3+ letter word of another name', () => {
  const names = { all: ['Fake Client', 'Maria Fakeperez', 'Fake Tester DM'], allowed: ['Fake Client', 'Ottis'] };
  const phone = `9${digits(8, 5)}`;
  for (const text of [
    `call ${phone.slice(0, 3)}/${phone.slice(3, 6)}/${phone.slice(6)}`,
    `call ${phone.slice(0, 3)}, ${phone.slice(3, 6)}, ${phone.slice(6)}`,
    `call ${inScript(phone, FULL_WIDTH)}`,
    `call ${inScript(phone, ARABIC_INDIC)}`,
  ])
    assert.equal(leakOf(text, names), 'phone', text);
  assert.equal(leakOf('write to fake.person＠example.test', names), 'email');
  assert.equal(leakOf('Maria said yes', names), 'name');
  assert.equal(leakOf('Fakeperez said yes', names), 'name');
  assert.equal(leakOf('The tester said yes', names), 'name', 'a word of another chat name');
  assert.equal(leakOf('Fake Client, the fake invoice is ready.', names), null, 'allowed words stay allowed');
  assert.equal(leakOf('DM me when ready', names), null, 'words under 3 letters are not names');
});

test('no-leak skips stopwords in names; the secrets joiner takes commas, colons, en and em dashes, four spaces', () => {
  assert.equal(leakOf('The fake invoice is ready, and the rest for later.', { all: ['The Office', 'Los del Fondo'], allowed: ['Fake Client'] }), null);
  assert.equal(leakOf('The office said yes.', { all: ['The Office'], allowed: ['Fake Client'] }), 'name', 'its other words still count');
  const code = digits(6, 2);
  const [a, b] = [code.slice(0, 3), code.slice(3)];
  for (const sep of [', ', ':', '–', '—', '    ']) assert.equal(hasSecrets(`Your verification code is ${a}${sep}${b}`), true, JSON.stringify(sep));
});
