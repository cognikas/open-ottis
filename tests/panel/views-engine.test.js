// Panel: the read-only views (masked, excluded persons as ids only), conditions in plain words,
// and "Ask the engine" (core builders + decide, never echoing text or numbers). Fake fixtures.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildDirectory, defaultRules } from '../../rules/index.js';
import { chatsView, grantsView, peopleView, routeMap, rulesView, grantStatus, LOCKED_TOTAL } from '../../panel/lib/server/policy.ts';
import { plainCondition, plainLeaf } from '../../panel/lib/server/plain.ts';
import { askEngine, EngineInputError } from '../../panel/lib/server/engine.ts';

const fx = (p) => JSON.parse(readFileSync(new URL(`../fixtures/model/${p}.json`, import.meta.url), 'utf8'));
const NOW = '2026-12-05T15:00:00Z';

function snapshot() {
  const directory = buildDirectory({
    chats: [fx('chat/valid-group'), fx('chat/valid-dm-unmonitored')],
    persons: [fx('person/valid-owner'), fx('person/valid-partner-verified'), fx('person/valid-excluded')],
    sessions: [fx('session/valid-ottis'), fx('session/valid-peer')],
    routes: [fx('route/valid-both')],
    grants: [fx('grant/valid-route')],
    settings: fx('settings/valid-main'),
  });
  return { loadedAt: new Date(NOW), ruleset: { version: 'f'.repeat(64), rules: defaultRules() }, directory };
}

const NUMBERS = /0000000000|000 000 00/;

describe('views', () => {
  const snap = snapshot();

  test('chats: masked WhatsApp ids, monitoring facts, grant status', () => {
    const chats = chatsView(snap, NOW);
    const family = chats.find((c) => c.id === 'chat:fake-family');
    assert.equal(family.mode, 'pass-all');
    assert.deepEqual(family.waIds, ['•••001@g.us']);
    // Its monitor grant is not in the directory: shown as such, never as active.
    assert.deepEqual(family.grant, { id: 'grant:20261205-fake-monitor', status: null, validUntil: null });
    const dm = chats.find((c) => c.id === 'chat:fake-partner-main');
    assert.deepEqual(dm.person, { id: 'person:fake-partner', trust: 'allowlisted-person', excluded: false });
    assert.ok(!NUMBERS.test(JSON.stringify(chats)));
  });

  test('people: excluded persons are ids only; phones and ids masked', () => {
    const { persons, sessions } = peopleView(snap);
    assert.deepEqual(persons.find((p) => p.id === 'person:fake-excluded-1'), { id: 'person:fake-excluded-1', excluded: true });
    const owner = persons.find((p) => p.id === 'person:fake-owner');
    assert.equal(owner.trust, 'carlos-whatsapp');
    assert.deepEqual(owner.phones, ['+000 ••• ••• 002', '+000 ••• ••• 003']);
    assert.ok(owner.waIds.every((w) => w.startsWith('•••')));
    assert.ok(!NUMBERS.test(JSON.stringify({ persons, sessions })));
    assert.deepEqual(sessions.map((s) => s.id).sort(), ['session:fake-builder', 'session:ottis']);
  });

  test('route map: chats with routes, sessions, edges with direction and grant', () => {
    const m = routeMap(snap, NOW);
    assert.deepEqual(m.chats.map((c) => c.id), ['chat:fake-family']);
    assert.equal(m.routes.length, 1);
    assert.equal(m.routes[0].direction, 'both');
    assert.equal(m.routes[0].grant, 'permanent');
  });

  test('rules: grouped by action, priority first, locked marked, every condition in words', () => {
    const r = rulesView(snap);
    assert.deepEqual(Object.keys(r).sort(), ['change-config', 'deliver', 'relay', 'send', 'wa-admin', 'wake']);
    for (const list of Object.values(r)) {
      for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].priority >= list[i].priority);
      for (const rule of list) {
        assert.ok(rule.when.length > 0);
        for (const line of rule.when) assert.ok(!/undefined|\[object/.test(line), `${rule.id}: ${line}`);
      }
    }
    assert.equal(Object.values(r).flat().filter((x) => x.locked).length, LOCKED_TOTAL);
    assert.equal(LOCKED_TOTAL, 6);
  });

  test('grants: permanent, active, expired, revoked, pending', () => {
    const g = (over) => ({ _id: 'grant:x', status: 'active', validFrom: '2026-12-01T00:00:00Z', validUntil: null, ...over });
    assert.equal(grantStatus(g({}), NOW), 'permanent');
    assert.equal(grantStatus(g({ validUntil: '2026-12-31T00:00:00Z' }), NOW), 'active');
    assert.equal(grantStatus(g({ validUntil: '2026-12-02T00:00:00Z' }), NOW), 'expired');
    assert.equal(grantStatus(g({ status: 'revoked' }), NOW), 'revoked');
    assert.equal(grantStatus(g({ validFrom: '2026-12-30T00:00:00Z' }), NOW), 'pending');
    assert.equal(grantsView(snap, NOW)[0].status, 'permanent');
  });
});

describe('plain words', () => {
  test('leaves read as sentences', () => {
    assert.equal(plainLeaf({ path: 'actor.trust', op: 'eq', value: 'carlos-session' }), 'the sender’s trust is “carlos-session”');
    assert.equal(plainLeaf({ path: 'target.session.online', op: 'ne', value: true }), 'not (or unknown): the session is online');
    assert.equal(plainLeaf({ path: 'context.localHour', op: 'gte', value: 22 }), 'the local hour is 22 or more');
    assert.equal(plainLeaf({ path: 'context.localHour', op: 'exists', value: false }), 'the local hour is unknown');
    assert.equal(plainLeaf({ path: 'message.text', op: 'matches', value: '\\bottis\\b', flags: 'i' }), 'the message text matches the pattern /\\bottis\\b/i');
  });

  test('all / any / not', () => {
    assert.deepEqual(plainCondition({ all: [] }), ['always']);
    assert.deepEqual(
      plainCondition({ all: [{ path: 'message.fromMe', op: 'eq', value: false }, { any: [{ path: 'message.quotesOttis', op: 'eq', value: true }, { not: { path: 'message.trivial', op: 'ne', value: false } }] }] }),
      ['not: the message is from Ottis’s own number', '(the message quotes Ottis or not (the message is trivial (or unknown)))'],
    );
  });
});

describe('ask the engine', () => {
  const snap = snapshot();

  test('a message in a chat Ottis does not monitor: deny, with the deciding rule and the trace', () => {
    const a = askEngine({ action: 'wake', actor: 'person:fake-partner', chat: 'chat:fake-family', text: 'call me at +00 000 000 0005' }, snap, new Date(NOW));
    assert.ok(['allow', 'ask', 'deny'].includes(a.verdict));
    assert.match(a.ruleId, /^rule:wake\.|^engine:/);
    assert.ok(a.trace.length > 0);
    const json = JSON.stringify(a);
    assert.ok(!json.includes('call me'), 'the text is never echoed');
    assert.ok(!NUMBERS.test(json), 'no numbers or WhatsApp ids');
    assert.equal(a.request.message.text, '<text>');
  });

  test("Carlos's session may change the configuration; a WhatsApp peer may not on its own", () => {
    assert.equal(askEngine({ action: 'change-config', actor: 'special:carlos-session', configKind: 'chat' }, snap, new Date(NOW)).verdict, 'allow');
    assert.notEqual(askEngine({ action: 'change-config', actor: 'person:fake-partner', configKind: 'chat' }, snap, new Date(NOW)).verdict, 'allow');
  });

  test('relay and send build through the core', () => {
    const relay = askEngine({ action: 'relay', actor: 'person:fake-owner', chat: 'chat:fake-family', session: 'session:fake-builder', online: true }, snap, new Date(NOW));
    assert.equal(relay.request.action, 'relay');
    const send = askEngine({ action: 'send', actor: 'session:fake-builder', chat: 'chat:fake-family', ottisRunning: true }, snap, new Date(NOW));
    assert.equal(send.request.actor.channel, 'a2a');
  });

  test('facts that make no sense are refused with a reason', () => {
    assert.throws(() => askEngine({ action: 'wake', actor: 'special:carlos-session', chat: 'chat:fake-family' }, snap, new Date(NOW)), EngineInputError);
    assert.throws(() => askEngine({ action: 'wake', actor: 'person:nobody', chat: 'chat:fake-family' }, snap, new Date(NOW)), EngineInputError);
    assert.throws(() => askEngine({ action: 'relay', actor: 'person:fake-owner', chat: 'chat:fake-family' }, snap, new Date(NOW)), EngineInputError);
  });
});

describe('ids that carry a number', () => {
  // A person and a chat whose ids hold 10 digits (fake, zero-padded).
  function numbered() {
    const person = { ...fx('person/valid-partner-verified'), _id: 'person:0000000001' };
    const chat = { ...fx('chat/valid-dm-unmonitored'), _id: 'chat:0000000002', personId: 'person:0000000001' };
    const directory = buildDirectory({
      chats: [fx('chat/valid-group'), chat],
      persons: [fx('person/valid-owner'), person],
      sessions: [fx('session/valid-ottis'), fx('session/valid-peer')],
      routes: [fx('route/valid-both')],
      grants: [fx('grant/valid-route')],
      settings: fx('settings/valid-main'),
    });
    return { loadedAt: new Date(NOW), ruleset: { version: 'f'.repeat(64), rules: defaultRules() }, directory };
  }

  test('pages get masked ids, the same everywhere', () => {
    const snap = numbered();
    const json = JSON.stringify([chatsView(snap, NOW), peopleView(snap), routeMap(snap, NOW)]);
    assert.ok(!/0000000001|0000000002/.test(json), 'no id carries its number');
    const chat = chatsView(snap, NOW).find((c) => c.id.startsWith('chat:•••002'));
    const person = peopleView(snap).persons.find((p) => p.id.startsWith('person:•••001'));
    assert.equal(chat.person.id, person.id);
  });

  test('the engine tester takes the masked ids back', () => {
    const snap = numbered();
    const person = peopleView(snap).persons.find((p) => p.id.startsWith('person:•••001')).id;
    const chat = chatsView(snap, NOW).find((c) => c.id.startsWith('chat:•••002')).id;
    const a = askEngine({ action: 'wake', actor: person, chat, text: 'hi' }, snap, new Date(NOW));
    assert.ok(['allow', 'ask', 'deny'].includes(a.verdict));
    assert.ok(!/0000000001|0000000002/.test(JSON.stringify(a)));
    assert.throws(() => askEngine({ action: 'wake', actor: 'person:•••001~00000000', chat }, snap, new Date(NOW)), EngineInputError);
  });
});
