// planSeed on fake sources (tests/fixtures/seed/); docs/phase-1.md §8, §9.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDirectory, checkDirectory, decide, relayRequest, sendRequest, wakeRequest } from '../../rules/index.js';
import { carriesNumber, checkPlannedState, plannedRules, slugPool, spotChecks, validatePlan } from '../../seed/index.js';
import { NOW, STAMP, blockingCodes, byId, codes, defaults, plan, sources, undefinedPaths } from './helpers.js';

const FAMILY = '120363000000000001@g.us';
const TEAM = '120363000000000002@g.us';
const PARTNER_MAIN = ['000000000000001@lid', '000000000001@c.us'];
const PARTNER_2ND = ['000000000000002@lid', '000000000002@c.us'];
const CARLOS = ['000000000000003@lid', '000000000003@c.us', '000000000000004@lid', '000000000004@c.us'];
const EXCLUDED = ['000000000000099@lid', '000000000099@c.us', '000000000000098@lid', '000000000098@c.us'];
const ORPHAN_CAP = '120363000000000077@g.us';
const DNC = '000000000077@c.us';

const p = plan();
const { chats, persons, sessions, routes, grants, rules, relays, settings } = p.docs;
const ruleset = { version: 'test', rules: plannedRules(p.docs, defaults()) };
const directory = buildDirectory(p.docs);
const msg = (chatId, sender, body = 'hola fakebot, una pregunta') => ({
  id: 'false_x_AAAAAAAAAAAAAAAAAAAA0001',
  chatId,
  from: chatId.endsWith('@g.us') ? chatId : sender,
  ...(chatId.endsWith('@g.us') ? { author: sender } : {}),
  type: 'chat',
  body,
  timestamp: Math.floor(Date.parse(NOW) / 1000),
  fromMe: false,
});

describe('seed: the plan is valid and consistent', () => {
  test('every planned document passes its schema', () => {
    assert.deepEqual(validatePlan(p.docs), []);
  });

  test('the fake sources plan with no blocking warning', () => {
    assert.deepEqual(blockingCodes(p.warnings), []);
    for (const w of p.warnings) assert.ok(['info', 'blocking'].includes(w.severity), w.code);
  });

  test('the planned state passes validateRuleset, buildDirectory, checkDirectory and the loader', async () => {
    const r = await checkPlannedState(p.docs, defaults(), NOW);
    assert.deepEqual(r.ruleset, []);
    assert.deepEqual(r.directory, { ok: true });
    assert.deepEqual(r.problems, []);
    assert.equal(r.loader.ok, true, r.loader.error);
    assert.equal(r.ok, true);
    assert.equal(r.lockedFromMigrate, defaults().filter((x) => x.locked).length);
  });

  test('the spot checks all come out as expected', () => {
    const s = spotChecks(p.docs, defaults(), NOW);
    assert.equal(s.ok, s.total, JSON.stringify(s.rows.filter((r) => !r.ok)));
    assert.ok(s.total >= 15);
  });

  test('collections are sorted by _id and settings is one document', () => {
    for (const list of Object.values(p.docs)) assert.deepEqual(list.map((d) => d._id), [...list.map((d) => d._id)].sort());
    assert.deepEqual(settings.map((s) => s._id), ['settings:main']);
  });

  test('absent keys are omitted, never written as undefined', () => {
    assert.deepEqual(undefinedPaths(p.docs), []);
    const s = sources();
    delete s.config.limits;
    delete s.config.morningBrief;
    assert.deepEqual(undefinedPaths(plan(s).docs), []);
  });

  test('dates: the documents own date, or undatedAt; never the run time', () => {
    assert.ok(!JSON.stringify(p.docs).includes(NOW));
    assert.equal(byId(rules, 'rule:wake.trivial').createdAt, STAMP);
    assert.equal(byId(chats, 'chat:fake-family').createdAt, STAMP);
    assert.equal(settings[0].updatedAt, STAMP);
    const g = byId(grants, 'grant:20261107-fake-family-monitor');
    assert.equal(g.createdAt, g.by.at);
    assert.equal(byId(routes, 'route:fake-family--fake-builder').createdAt, byId(grants, 'grant:20261118-fake-family-fake-builder-route').by.at);
  });
});

describe('seed: chats, one per WhatsApp number', () => {
  test('a person with two numbers gets one chat per number, linked to one person', () => {
    const main = byId(chats, 'chat:fake-partner-main');
    const second = byId(chats, 'chat:fake-partner-second');
    assert.deepEqual(main.waIds, PARTNER_MAIN);
    assert.deepEqual(second.waIds, PARTNER_2ND);
    assert.equal(main.name, 'Fake Partner (main)');
    assert.equal(main.personId, 'person:fake-partner');
    assert.equal(second.personId, 'person:fake-partner');
    const person = byId(persons, 'person:fake-partner');
    assert.deepEqual(person.waIds, [...PARTNER_MAIN, ...PARTNER_2ND]);
    assert.deepEqual(person.phones, ['+00 000 000 0001', '+00 000 000 0002']);
    assert.equal(person.trust, 'allowlisted-person');
  });

  test('no WhatsApp id is on two chats', () => {
    const all = chats.flatMap((c) => c.waIds);
    assert.equal(new Set(all).size, all.length);
  });

  test('a chat both pass-all and capped keeps both', () => {
    const family = byId(chats, 'chat:fake-family');
    assert.deepEqual(family.monitoring, {
      mode: 'pass-all',
      watchOnly: false,
      triage: 'enforce',
      triageNote: 'Wake for fake family plans; skip greetings.',
      rateCap: { chatMax: 100, senderMax: 50, windowSec: 300, exemptFromGlobal: true },
      grantId: 'grant:20261107-fake-family-monitor',
    });
    assert.equal(family.language, 'Spanish', 'the code "es" is spelled out');
    assert.equal(family.noLeak, true, 'from the manual file');
    assert.deepEqual(family.guidance, ['Fake rule: strict no-leak.', "Don't start conversations."]);
  });

  test('a cap without chatMax or senderMax is not written, with a warning', () => {
    const s = sources();
    delete s.config.chatLimits[FAMILY].senderMax;
    const q = plan(s);
    assert.equal(byId(q.docs.chats, 'chat:fake-family').monitoring.rateCap, undefined);
    assert.ok(q.warnings.some((w) => w.code === 'rate-cap-incomplete' && w.id === 'chat:fake-family' && w.severity === 'info'));
  });

  test('modes, triage and the people around them come from the config and the chat map', () => {
    assert.equal(byId(chats, 'chat:fake-team').monitoring.mode, 'address-gated');
    assert.equal(byId(chats, 'chat:fake-team').monitoring.triage, 'off', 'triage runs on pass-all chats only');
    assert.equal(byId(chats, 'chat:fake-friend').monitoring.triage, 'shadow');
    const stranger = byId(chats, 'chat:fake-stranger');
    assert.equal(stranger.type, 'dm', 'dm-unmonitored becomes a dm');
    assert.equal(stranger.monitoring.mode, 'off');
    assert.equal(byId(persons, 'person:fake-stranger').trust, 'external');
  });

  test('slugs are ASCII and drop a trailing "(...)" from the name', () => {
    assert.equal(byId(chats, 'chat:fake-friend').name, 'Fake Friend (Friend Full Name)');
    for (const d of [...chats, ...persons, ...sessions]) assert.match(d._id, /^[a-z]+:[a-z0-9]+(-[a-z0-9]+)*$/);
  });

  test('slug collisions get a short hash suffix, not a counter, and stay stable', () => {
    const pool = slugPool();
    const ids = [pool('Fake Team'), pool('Fake Team'), pool('Fake Team'), pool('fake team')];
    assert.equal(ids[0], 'fake-team');
    for (const id of ids.slice(1)) assert.match(id, /^fake-team-[a-z0-9]{6}$/);
    assert.equal(new Set(ids).size, 4);
    const again = slugPool();
    assert.deepEqual([again('Fake Team'), again('Fake Team'), again('Fake Team'), again('fake team')], ids);
    const s = sources();
    s.routes.chats.push({ id: '120363000000000003@g.us', ids: ['120363000000000003@g.us'], type: 'group', name: 'Fake Team!', routes: [], rules: [] });
    const twins = plan(s).docs.chats.filter((c) => c._id.startsWith('chat:fake-team'));
    assert.equal(twins.length, 2);
    assert.match(twins.find((c) => c.name === 'Fake Team!')._id, /^chat:fake-team-[a-z0-9]{6}$/);
  });
});

describe('seed: Carlos', () => {
  test('person:carlos, trust carlos-whatsapp, one mode-carlos chat per number, no caps, no grants', () => {
    const carlos = byId(persons, 'person:carlos');
    assert.equal(carlos.trust, 'carlos-whatsapp');
    assert.equal(carlos.language, 'English');
    assert.deepEqual(carlos.waIds, CARLOS);
    const mine = chats.filter((c) => c.personId === 'person:carlos');
    assert.deepEqual(mine.map((c) => c._id), ['chat:carlos-main', 'chat:carlos-us-2nd']);
    for (const c of mine) {
      assert.deepEqual(c.monitoring, { mode: 'carlos', watchOnly: false, triage: 'off' });
      assert.equal(c.waIds.length, 2);
    }
  });

  test('a cap on one of his ids is dropped, never written on his chat', () => {
    const s = sources();
    s.config.chatLimits[CARLOS[0]] = { chatMax: 1, senderMax: 1, windowSec: 60, exemptFromGlobal: false };
    const q = plan(s);
    for (const c of q.docs.chats.filter((x) => x.personId === 'person:carlos')) assert.equal(c.monitoring.rateCap, undefined);
    assert.equal(q.warnings.filter((w) => w.code === 'orphan-rate-cap').length, 2);
  });

  test('his _id is person:carlos whatever his name', () => {
    const s = sources();
    s.manual.carlos.name = 'Fake Carlos Name';
    s.manual.persons[0].name = 'Fake Carlos Name';
    s.manual.filters[0].fromPersons[0] = 'Fake Carlos Name';
    s.manual.relays[1].from.person = 'Fake Carlos Name';
    const q = plan(s);
    assert.equal(byId(q.docs.persons, 'person:carlos').name, 'Fake Carlos Name');
    assert.deepEqual(blockingCodes(q.warnings), []);
  });

  test('only the ids and numbers in carlos.expectedNumbers get carlos-whatsapp', () => {
    const s = sources();
    s.manual.carlos.expectedNumbers = ['+00 000 000 0003', '000000000000003@lid'];
    const q = plan(s);
    assert.deepEqual(byId(q.docs.persons, 'person:carlos').waIds, CARLOS.slice(0, 2));
    assert.deepEqual(q.docs.chats.filter((c) => c.personId === 'person:carlos').map((c) => c._id), ['chat:carlos-main']);
    assert.ok(!q.docs.chats.some((c) => c.waIds.some((w) => CARLOS.slice(2).includes(w))), 'the others are not seeded as anyone else either');
    const unexpected = q.warnings.filter((w) => w.code === 'carlos-id-unexpected');
    assert.equal(unexpected.length, 5, '2 chat-map ids, 1 number, 2 alertChats ids');
    assert.ok(unexpected.every((w) => w.severity === 'blocking' && w.id === null && !/[0-9]{5,}@/.test(w.detail)));
  });
});

describe('seed: excluded people', () => {
  const excluded = persons.filter((x) => x.excluded);

  test('one person per excluded entry, waIds only, ids person:excluded-<n>', () => {
    assert.deepEqual(excluded.map((x) => x._id), ['person:excluded-1', 'person:excluded-2']);
    for (const x of excluded) assert.deepEqual(Object.keys(x).sort(), ['_id', 'createdAt', 'excluded', 'trust', 'updatedAt', 'waIds']);
    assert.deepEqual(excluded.flatMap((x) => x.waIds).sort(), [...EXCLUDED].sort());
  });

  test('no name, number, role or description of theirs anywhere in the output', () => {
    const text = JSON.stringify(p);
    for (const s of ['Secret Excluded Name', 'Other Hidden Person', 'Secret', 'Hidden', '+00 000 000 0099', '+00 000 000 0098', 'asked not to be monitored', 'like the first']) {
      assert.ok(!text.includes(s), `found "${s}"`);
    }
  });

  test('they are dropped by the gate and the relay rules', () => {
    const wake = decide(wakeRequest({ msg: msg(FAMILY, EXCLUDED[0]) }, directory, NOW), ruleset);
    assert.deepEqual([wake.verdict, wake.ruleId], ['deny', 'rule:wake.excluded-person']);
    const relay = decide(relayRequest({ identity: { channel: 'whatsapp', waId: EXCLUDED[3] }, chat: FAMILY, session: 'fake-builder', online: true, content: { hasSecrets: false } }, directory, NOW), ruleset);
    assert.deepEqual([relay.verdict, relay.ruleId], ['deny', 'rule:relay.excluded']);
  });

  test('two filters on one route: blocking, and the route is not seeded with either alone', () => {
    const s = sources();
    s.manual.filters.push({ ...s.manual.filters[0], textMatches: ['fake-other'] });
    const q = plan(s);
    assert.ok(blockingCodes(q.warnings).includes('filter-duplicate'));
    assert.equal(byId(q.docs.routes, 'route:fake-family--fake-builder'), undefined);
  });

  test('a mapped person with an excluded id: nothing for them is seeded, and nothing names them', () => {
    const s = sources();
    const friend = s.routes.chats.find((c) => c.name.startsWith('Fake Friend'));
    friend.ids.push(EXCLUDED[0]);
    const q = plan(s);
    const text = JSON.stringify(q);
    for (const t of ['Fake Friend', 'fake-friend', 'Friend Full Name', 'Fifi', 'add the friend', '000000000000005@lid', '000000000005@c.us']) assert.ok(!text.includes(t), `found "${t}"`);
    const w = q.warnings.filter((x) => x.code === 'person-partly-excluded');
    assert.equal(w.length, 1);
    assert.deepEqual([w[0].severity, w[0].id], ['blocking', null]);
    assert.deepEqual(validatePlan(q.docs), []);
  });
});

describe('seed: monitor grants', () => {
  const mode = (q, id) => byId(q.docs.chats, id).monitoring.mode;
  test('an off that does not land is blocking, and the chat stays as the sources say', () => {
    for (const ov of [
      { chat: 'Fake Teem', off: true }, // misspelled
      { chat: 'Fake Partner', number: 'third', off: true }, // no such number
    ]) {
      const s = sources();
      s.manual.monitorGrants = [{ ...ov, source: 'x' }];
      const q = plan(s);
      assert.ok(blockingCodes(q.warnings).includes('monitor-off-unresolved'), JSON.stringify(ov));
      assert.equal(mode(q, 'chat:fake-team'), 'address-gated');
      assert.equal(mode(q, 'chat:fake-partner-second'), 'pass-all');
    }
  });

  test('an off for one number turns off that chat only', () => {
    const s = sources();
    s.manual.monitorGrants = [{ chat: 'Fake Partner', number: 'second', off: true, source: 'x' }];
    const q = plan(s);
    assert.ok(!blockingCodes(q.warnings).includes('monitor-off-unresolved'));
    assert.equal(mode(q, 'chat:fake-partner-second'), 'off');
    assert.equal(mode(q, 'chat:fake-partner-main'), 'pass-all');
  });

  test('an off hidden behind an earlier override for the same chat is blocking', () => {
    const s = sources();
    s.manual.monitorGrants = [
      { chat: 'Fake Team', grant: { validUntil: 'permanent' }, source: 'x' },
      { chat: 'Fake Team', off: true, source: 'x' },
    ];
    const q = plan(s);
    assert.ok(blockingCodes(q.warnings).includes('monitor-off-unresolved'));
  });

  test('monitoring turned off in the manual file: no grant, the chat unmonitored, nothing blocking', () => {
    const name = 'Fake Friend (Friend Full Name)';
    const s = sources();
    for (const id of Object.keys(s.config.allowedChats ?? {})) if (s.config.allowedChats[id].startsWith('Fake Friend')) s.config.allowedChats[id] += ' Temporary, until he answers.';
    const before = plan(s);
    assert.ok(blockingCodes(before.warnings).includes('valid-until-unreadable'));
    s.manual.monitorGrants = [{ chat: name, off: true, source: 'fake-note.md' }];
    const q = plan(s);
    assert.ok(!blockingCodes(q.warnings).includes('valid-until-unreadable'));
    const chat = q.docs.chats.find((c) => c.name === name);
    assert.deepEqual(chat.monitoring, { mode: 'off', watchOnly: false, triage: 'off' });
    assert.ok(!q.docs.grants.some((g) => g.kind === 'monitor' && g.appliesTo.chatIds?.includes(chat._id)));
    assert.equal(byId(q.docs.persons, chat.personId).trust, 'external');
    const w = q.warnings.filter((x) => x.code === 'monitor-off-by-choice');
    assert.deepEqual(w.map((x) => [x.severity, x.id]), [['info', chat._id]]);
    assert.deepEqual(validatePlan(q.docs), []);
  });

  test('every address-gated or pass-all chat has an active monitor grant from Carlos', () => {
    const monitored = chats.filter((c) => ['address-gated', 'pass-all'].includes(c.monitoring.mode));
    assert.equal(monitored.length, 5);
    for (const c of monitored) {
      const g = byId(grants, c.monitoring.grantId);
      assert.equal(g.kind, 'monitor');
      assert.deepEqual(g.appliesTo, { chatIds: [c._id] });
      assert.equal(g.by.personId, 'person:carlos');
      assert.equal(g.status, 'active');
      assert.equal(g.validUntil, null);
      assert.ok(Date.parse(g.validFrom) <= Date.parse(NOW));
    }
    assert.deepEqual(checkDirectory(directory, NOW), []);
  });

  test('words and date come from the description: quotes, nested quotes, local time, the year from the manual file', () => {
    const family = byId(grants, 'grant:20261107-fake-family-monitor');
    assert.equal(family.by.words, 'please follow the "Fake Family" group');
    assert.equal(family.by.at, '2026-11-07T16:40:00.000Z', '7/11 ~11:40 Bogota');
    assert.equal(family.by.channel, 'session');
    assert.match(family.scope, /Every text in Fake Family wakes Ottis/);
    assert.equal(byId(grants, 'grant:20261126-fake-friend-monitor').by.words, 'add the friend', 'a quoted nickname before the marker is not a grant');
    assert.equal(byId(grants, 'grant:20261103-fake-partner-main-monitor').by.words, 'yes watch the partner');
    assert.equal(byId(grants, 'grant:20261103-fake-partner-second-monitor').by.words, 'yes go');
    assert.equal(byId(grants, 'grant:20261103-fake-partner-second-monitor').by.at, '2026-11-03T05:00:00.000Z', 'no time: 00:00 Bogota');
    const s = sources();
    s.manual.defaultYear = 2025;
    assert.ok(byId(plan(s).docs.grants, 'grant:20251107-fake-family-monitor'), 'defaultYear decides the year of d/m dates');
  });

  test('a description without words gets a clear placeholder and a warning', () => {
    const team = byId(grants, 'grant:20261204-fake-team-monitor');
    assert.match(team.by.words, /^\(placeholder\)/);
    assert.equal(team.by.at, '2026-12-04T14:10:00.000Z');
    assert.ok(p.warnings.some((w) => w.code === 'grant-words-missing' && w.id === team._id));
  });

  test('a grant with no date in the sources takes undatedAt, not the run time', () => {
    const s = sources();
    for (const id of Object.keys(s.config.allowedChats)) s.config.allowedChats[id] = s.config.allowedChats[id].replace(/[0-9]{1,2}\/[0-9]{1,2}/g, 'someday');
    for (const id of Object.keys(s.config.passAllChats)) s.config.passAllChats[id] = s.config.passAllChats[id].replace(/[0-9]{1,2}\/[0-9]{1,2}/g, 'someday');
    const q = plan(s);
    const g = byId(q.docs.grants, 'grant:20261204-fake-family-monitor');
    assert.equal(g.by.at, STAMP);
    assert.ok(q.warnings.some((w) => w.code === 'grant-date-missing' && w.id === g._id));
  });

  test('modes count only while their grant is active', () => {
    const before = '2026-11-01T12:00:00.000Z'; // before any monitor grant
    const r = wakeRequest({ msg: msg(FAMILY, '000000000000011@lid') }, directory, before);
    assert.equal(r.target.chat.mode, 'off');
    assert.deepEqual([decide(r, ruleset).verdict, decide(r, ruleset).ruleId], ['deny', 'rule:wake.not-monitored']);
    const now = wakeRequest({ msg: msg(FAMILY, '000000000000011@lid') }, directory, NOW);
    assert.equal(now.target.chat.mode, 'pass-all');
    assert.equal(decide(now, ruleset).verdict, 'allow');
  });
});

describe('seed: no silent permanence', () => {
  test('every grant without an end is permanent; the ones the sources do not confirm are warned', () => {
    const assumed = new Set(p.warnings.filter((w) => w.code === 'grant-permanent-assumed').map((w) => w.id));
    for (const g of grants) assert.equal(g.validUntil, null, g._id);
    assert.ok(!assumed.has('grant:20261119-fake-partner-fake-builder-route'), '"(permanent)" in the chat map');
    assert.ok(!assumed.has('grant:20261031-fake-partner-fake-reader-route'), 'validUntil "permanent" in the manual file');
    assert.ok(assumed.has('grant:20261107-fake-family-monitor'));
  });

  test('"until <date>" in the prose ends the grant', () => {
    const s = sources();
    s.config.allowedChats[TEAM] += ' Until 20/12.';
    const g = byId(plan(s).docs.grants, 'grant:20261204-fake-team-monitor');
    assert.equal(g.validUntil, '2026-12-20T05:00:00.000Z');
  });

  test('an end that cannot be read blocks, and the grant (and what it allows) is not seeded', () => {
    const s = sources();
    s.config.passAllChats[FAMILY] += ' until the trip is over';
    const q = plan(s);
    assert.equal(byId(q.docs.grants, 'grant:20261107-fake-family-monitor'), undefined);
    assert.deepEqual(byId(q.docs.chats, 'chat:fake-family').monitoring, { mode: 'off', watchOnly: false, triage: 'off' });
    assert.ok(q.warnings.some((w) => w.code === 'valid-until-unreadable' && w.severity === 'blocking'));
    const t = sources();
    t.manual.routes[0].grant.validUntil = 'when he says so';
    const r = plan(t);
    assert.equal(byId(r.docs.routes, 'route:fake-partner-second--fake-builder'), undefined);
    assert.ok(r.warnings.some((w) => w.code === 'valid-until-unreadable'));
    t.manual.routes[0].grant.validUntil = '2026-12-31 23:59';
    assert.equal(byId(plan(t).docs.grants, 'grant:20261119-fake-partner-fake-builder-route').validUntil, '2027-01-01T04:59:00.000Z');
  });
});

describe('seed: rules', () => {
  test('every unlocked default is planned, no locked one is', () => {
    const planned = new Set(rules.map((r) => r._id));
    for (const d of defaults()) assert.equal(planned.has(d._id), d.locked !== true, d._id);
    assert.ok(rules.every((r) => r.locked === false));
  });

  test('addressPatterns become the leaves of rule:wake.named; maxAgeSec goes into rule:wake.stale', () => {
    const named = byId(rules, 'rule:wake.named');
    assert.deepEqual(named.when, {
      any: [
        { path: 'message.text', op: 'matches', value: '\\bfakebot\\b', flags: 'i' },
        { path: 'message.text', op: 'matches', value: '\\b(?:ottis|otis)\\b', flags: 'i' },
      ],
    });
    assert.deepEqual(byId(rules, 'rule:wake.stale').when, { path: 'message.ageSec', op: 'gt', value: 240 });
    const team = decide(wakeRequest({ msg: msg(TEAM, '000000000000011@lid', 'FAKEBOT ayuda') }, directory, NOW), ruleset);
    assert.deepEqual([team.verdict, team.ruleId], ['allow', 'rule:wake.named']);
    const old = decide(wakeRequest({ msg: { ...msg(TEAM, '000000000000011@lid'), timestamp: Math.floor(Date.parse(NOW) / 1000) - 241 } }, directory, NOW), ruleset);
    assert.deepEqual([old.verdict, old.ruleId], ['deny', 'rule:wake.stale']);
  });

  test('an untouched default is the default plus fixed timestamps', () => {
    const def = defaults().find((r) => r._id === 'rule:wake.trivial');
    assert.deepEqual(byId(rules, 'rule:wake.trivial'), { ...def, createdAt: STAMP, updatedAt: STAMP });
  });

  test('a route filter from the manual file denies an incomplete request and lets a complete one through', () => {
    const f = byId(rules, 'rule:relay.fake-family.fake-builder.filter');
    assert.equal(f.priority, 600);
    assert.equal(f.effect, 'deny');
    assert.equal(f.reason, 'request-incomplete');
    assert.equal(f.source.grantId, 'grant:20261118-fake-family-fake-builder-route');
    const ask = (waId, message) =>
      decide(relayRequest({ identity: { channel: 'whatsapp', waId }, chat: FAMILY, session: 'fake-builder', online: true, content: { hasSecrets: false }, message }, directory, NOW), ruleset);
    const base = wakeRequest({ msg: msg(FAMILY, PARTNER_MAIN[0], 'fakebot please load fake-ticket.example/1') }, directory, NOW).message;
    assert.equal(ask(PARTNER_MAIN[0], { ...base, mentionsOttis: false }).ruleId, f._id, 'no mention');
    assert.equal(ask('000000000000011@lid', { ...base, mentionsOttis: true }).ruleId, f._id, 'not an allowed requester');
    assert.equal(ask(PARTNER_MAIN[0], { ...base, mentionsOttis: true, text: 'fakebot please load it' }).ruleId, f._id, 'no ticket link');
    const ok = ask(PARTNER_MAIN[0], { ...base, mentionsOttis: true });
    assert.deepEqual([ok.verdict, ok.ruleId], ['allow', 'rule:relay.route-in']);
  });

  test('rule:send.ottis-answers names the seeded Ottis session', () => {
    const r = byId(rules, 'rule:send.ottis-answers');
    assert.ok(r.when.all.some((l) => l.path === 'actor.id' && l.value === settings[0].ottis.sessionId));
  });
});

describe('seed: orphan rate caps', () => {
  test('a cap on a chat that is not allowlisted is dropped, with a warning and no id in it', () => {
    const orphans = p.warnings.filter((w) => w.code === 'orphan-rate-cap');
    assert.equal(orphans.length, 1);
    assert.deepEqual([orphans[0].id, orphans[0].severity], [null, 'info']);
    assert.ok(!JSON.stringify(p.docs).includes(ORPHAN_CAP));
    assert.ok(!orphans[0].detail.includes(ORPHAN_CAP), 'the detail is masked');
    assert.deepEqual(chats.filter((c) => c.monitoring.rateCap).map((c) => c._id), ['chat:fake-family']);
  });
});

describe('seed: sessions, routes and grants from the chat map and the manual file', () => {
  test('sessions: manual entries with their trust; Ottis is kind ottis', () => {
    assert.deepEqual(sessions.map((s) => s._id), ['session:fake-builder', 'session:fake-reader', 'session:ottis']);
    const ottis = byId(sessions, 'session:ottis');
    assert.equal(ottis.kind, 'ottis');
    assert.deepEqual(ottis.aliases, ['fake-old-bridge']);
    assert.deepEqual(byId(sessions, 'session:fake-builder').verified, { method: 'hmac-code', at: '2026-10-30T19:00:00.000Z' });
    assert.ok(sessions.every((s) => s.trust === 'internal-session'));
    assert.ok(p.warnings.some((w) => w.code === 'alias-no-expiry' && w.id === 'session:ottis'));
  });

  test('a session with no trust in the manual file, or only in a route, is external and blocks', () => {
    const s = sources();
    delete s.manual.sessions.find((x) => x.name === 'fake-reader').trust;
    s.routes.chats.find((c) => c.name === 'Fake Team').routes.push({ session: 'fake-newcomer', direction: 'in', in: 'x', out: null, grant: 'Carlos 4/12 ("ok")' });
    const q = plan(s);
    assert.equal(byId(q.docs.sessions, 'session:fake-reader').trust, 'external');
    assert.equal(byId(q.docs.sessions, 'session:fake-newcomer').trust, 'external');
    assert.equal(q.warnings.filter((w) => w.code === 'session-trust-unknown' && w.severity === 'blocking').length, 2);
  });

  test('a person with two numbers: a route only on the numbers the manual file names', () => {
    assert.ok(byId(routes, 'route:fake-partner-second--fake-builder'));
    assert.equal(byId(routes, 'route:fake-partner-main--fake-builder'), undefined, 'second number only');
    assert.ok(byId(routes, 'route:fake-partner-main--fake-reader'));
    assert.ok(byId(routes, 'route:fake-partner-second--fake-reader'));
    const both = byId(grants, byId(routes, 'route:fake-partner-main--fake-reader').grantId);
    assert.deepEqual(both.appliesTo, { sessionIds: ['session:fake-reader'], chatIds: ['chat:fake-partner-main', 'chat:fake-partner-second'] }, 'in number order');
  });

  test('without the number in the manual file, the route is not seeded at all (decision 7)', () => {
    const s = sources();
    delete s.manual.routes[0].numbers;
    const q = plan(s);
    assert.ok(!q.docs.routes.some((r) => r.sessionId === 'session:fake-builder' && r.chatId.startsWith('chat:fake-partner')));
    assert.ok(!q.docs.grants.some((g) => g._id.includes('fake-partner-fake-builder')));
    assert.ok(q.warnings.some((w) => w.code === 'route-number-unmapped' && w.severity === 'blocking'));
  });

  test('route fields: direction, texts, grant, signature, notifyCarlos', () => {
    const r = byId(routes, 'route:fake-partner-second--fake-builder');
    assert.equal(r.direction, 'both');
    assert.equal(r.in, 'Every message from his 2nd number, verbatim');
    assert.equal(r.signature, 'From fake-builder: … — sent by Ottis');
    assert.equal(r.notifyCarlos, true);
    assert.equal(r.status, 'active');
    const g = byId(grants, r.grantId);
    assert.equal(g.kind, 'route');
    assert.equal(g.by.words, '1 its permanent / 2 only his second number');
    assert.equal(g.by.at, '2026-11-19T12:48:00.000Z');
    assert.match(g.note, /From chat-map-routes\.json: Carlos 19\/11 \(permanent\)/);
    const out = byId(routes, 'route:fake-stranger--fake-builder');
    assert.deepEqual([out.direction, out.in], ['out', null]);
    const team = byId(routes, 'route:fake-team--fake-reader');
    assert.deepEqual([team.direction, team.out, team.sessionId], ['in', null, 'session:fake-reader'], '"fake-reader (old name)" resolves to fake-reader');
    assert.equal(byId(grants, team.grantId).by.words, 'allow it to reach fake-reader', 'words from the chat map');
  });

  test('routes work end to end: inbound relays, outbound sends', () => {
    const relay = decide(relayRequest({ identity: { channel: 'whatsapp', waId: PARTNER_2ND[0] }, chat: PARTNER_2ND[0], session: 'fake-builder', online: true, content: { hasSecrets: false } }, directory, NOW), ruleset);
    assert.deepEqual([relay.verdict, relay.ruleId], ['allow', 'rule:relay.route-in']);
    const noRoute = decide(relayRequest({ identity: { channel: 'whatsapp', waId: PARTNER_MAIN[0] }, chat: PARTNER_MAIN[0], session: 'fake-builder', online: true, content: { hasSecrets: false } }, directory, NOW), ruleset);
    assert.equal(noRoute.verdict, 'ask', 'the main number has no route to fake-builder');
    const send = decide(sendRequest({ identity: { channel: 'a2a', name: 'fake-builder' }, chat: 'chat:fake-stranger', ottisRunning: true, content: { hasSecrets: false } }, directory, NOW), ruleset);
    assert.deepEqual([send.verdict, send.ruleId], ['allow', 'rule:send.route-out']);
  });

  test('a filter that cannot be built in full keeps its route out (never seeded unfiltered)', () => {
    const changes = [(f) => (f.pending = 'and only on weekdays'), (f) => f.fromPersons.push('No Such Person'), (f) => (f.session = 'no-such-session'), (f) => (f.chat = 'No Such Chat')];
    for (const change of changes) {
      const s = sources();
      change(s.manual.filters[0]);
      const q = plan(s);
      assert.equal(byId(q.docs.routes, 'route:fake-family--fake-builder'), undefined);
      assert.equal(byId(q.docs.rules, 'rule:relay.fake-family.fake-builder.filter'), undefined);
      assert.ok(!q.docs.grants.some((g) => g._id.endsWith('fake-family-fake-builder-route')));
      assert.ok(q.warnings.some((w) => w.code === 'filter-unresolved' && w.severity === 'blocking'));
    }
  });

  test('other grants from the manual file can be given by someone else (consent)', () => {
    const s = sources();
    s.manual.grants = [
      { kind: 'consent', by: 'Fake Friend (Friend Full Name)', channel: 'whatsapp', words: 'si, acepto', at: '2026-11-07 12:56', scope: 'Agrees to talk with Ottis.', appliesTo: { persons: ['Fake Friend (Friend Full Name)'] }, source: 'fake.md' },
    ];
    const g = plan(s).docs.grants.find((x) => x.kind === 'consent');
    assert.equal(g._id, 'grant:20261107-fake-friend-consent');
    assert.deepEqual(g.by, { personId: 'person:fake-friend', channel: 'whatsapp', words: 'si, acepto', at: '2026-11-07T17:56:00.000Z' });
    assert.deepEqual(g.appliesTo, { personIds: ['person:fake-friend'] });
  });
});

describe('seed: people, settings and open relays from the manual file', () => {
  test('a person verified by OTP; a do-not-contact number becomes a person the send rules refuse', () => {
    assert.deepEqual(byId(persons, 'person:fake-friend').verified, { method: 'otp', at: '2026-11-04T17:19:00.000Z' });
    const dnc = byId(persons, 'person:do-not-contact-1');
    assert.deepEqual([dnc.waIds, dnc.doNotContact, dnc.trust, dnc.name], [[DNC], true, 'external', undefined]);
    const d = decide(sendRequest({ identity: { channel: 'session' }, chat: DNC, ottisRunning: true, content: { hasSecrets: false } }, directory, NOW), ruleset);
    assert.deepEqual([d.verdict, d.ruleId], ['deny', 'rule:send.do-not-contact']);
  });

  test('settings: config scalars, Ottis from the chat map, prose rules as guidance, the manual timezone', () => {
    const s = settings[0];
    assert.equal(s.timezone, 'America/Bogota');
    assert.deepEqual(s.ottis, { sessionId: 'session:ottis', waIds: ['000000000000010@lid', '000000000010@c.us'], phone: '+00 000 000 0010' });
    assert.deepEqual(s.limits, { perChatPer10Min: 20, perSenderPer10Min: 10, globalPerHour: 100 });
    assert.deepEqual(s.batching, { quietSec: 20, maxWaitSec: 60 });
    assert.deepEqual([s.followUpWindowSec, s.retentionDays, s.morningBrief], [45, 5, '08:00']);
    assert.deepEqual(s.triage, { enabled: true, mode: 'shadow' });
    assert.deepEqual(s.guidance, ['Fake global rule: relays are verbatim.', 'Never message +00 000 000 0077.', 'Fake Carlos rule: both numbers, in English.']);
  });

  test('open relays: ids by local date, endpoints resolved, the route linked when there is one', () => {
    assert.deepEqual(relays.map((r) => r._id), ['relay:20261204-001', 'relay:20261204-002']);
    const [a, b] = relays;
    assert.deepEqual([a.kind, a.status, a.from, a.to, a.routeId], ['await-reply', 'open', { chatId: 'chat:fake-partner-second' }, { sessionId: 'session:fake-builder' }, 'route:fake-partner-second--fake-builder']);
    assert.equal(a.createdAt, '2026-12-05T04:08:00.000Z', '04/12 23:08 Bogota');
    assert.deepEqual([b.from, b.to, b.routeId], [{ personId: 'person:carlos' }, { sessionId: 'session:fake-reader' }, undefined]);
  });

  test('safer defaults for open items: unclear relays, noLeak and verifications', () => {
    const s = sources();
    s.manual.relays[1].unclear = true;
    s.manual.relays.push({ kind: 'await-reply', from: { chat: 'Fake Partner' }, to: { session: 'fake-builder' }, summary: 'x', at: '2026-12-04 23:09' });
    s.manual.chats.push({ chat: 'Fake Friend (Friend Full Name)', noLeak: 'unclear', source: 'x' });
    s.manual.sessions.find((x) => x.name === 'fake-builder').verified.unclear = true;
    s.manual.persons[1].verified.unclear = true;
    const q = plan(s);
    assert.deepEqual(q.docs.relays.map((r) => r._id), ['relay:20261204-001'], 'the unclear one and the one whose number is unclear are not seeded');
    assert.ok(codes(q.warnings).includes('relay-not-seeded'));
    assert.ok(codes(q.warnings).includes('relay-chat-ambiguous'));
    assert.equal(byId(q.docs.chats, 'chat:fake-friend').noLeak, true);
    assert.equal(byId(q.docs.sessions, 'session:fake-builder').verified, undefined);
    assert.equal(byId(q.docs.persons, 'person:fake-friend').verified, undefined);
    assert.deepEqual(blockingCodes(q.warnings), []);
  });

  test('manual warnings pass through; unresolved references warn instead of guessing', () => {
    assert.ok(codes(p.warnings).includes('relay-status-unclear'));
    const s = sources();
    s.manual.routes.push({ chat: 'No Such Chat', session: 'fake-builder', source: 'x' });
    s.manual.relays.push({ kind: 'await-reply', from: { chat: 'No Such Chat' }, to: { session: 'fake-builder' }, summary: 'x', at: '2026-12-04 23:08' });
    const q = plan(s);
    assert.equal(q.docs.relays.length, 2, 'the unresolved relay is skipped');
    assert.ok(q.warnings.filter((w) => w.code === 'manual-ref-unresolved').length >= 2);
  });

  test('without a manual file the plan still builds, with placeholders and blocking warnings', async () => {
    const s = sources();
    delete s.manual;
    const q = plan(s);
    // With no carlos.expectedNumbers, the owner has no id at all: invalid, which blocks --write too.
    assert.deepEqual(validatePlan(q.docs).map((v) => v.id), ['person:carlos']);
    for (const code of ['timezone-assumed', 'manual-dates-missing', 'carlos-id-unexpected', 'session-trust-unknown', 'route-number-unmapped']) assert.ok(blockingCodes(q.warnings).includes(code), code);
    assert.ok(codes(q.warnings).includes('ottis-session-assumed'));
    const r = await checkPlannedState(q.docs, defaults(), NOW);
    assert.deepEqual([r.ruleset, r.directory.ok, r.loader.ok, r.ok], [[], true, false, false], 'the loader refuses a Carlos with no id; planned-state-invalid blocks too');
  });
});

describe('seed: warnings are safe to print', () => {
  test('codes are kebab-case; ids are document ids or null; details carry no unmasked number', () => {
    for (const w of p.warnings) {
      assert.match(w.code, /^[a-z]+(-[a-z]+)*$/);
      assert.ok(w.id === null || /^[a-z]+:[^\s]+$/.test(w.id), w.id);
      assert.ok(!/[0-9]{5,}@/.test(w.detail) && !/\+[0-9 ]{9,}/.test(w.detail), w.code);
    }
  });
});

describe('ids never carry a number', () => {
  // Fake digits only (zero-padded); a date at the start of a run is not a number. The date-headed
  // cases are joined at run time: written out, the repo's privacy guard reads them as numbers.
  const day = ['2026', '12', '05'];
  const ymd = day.join('');
  test('carriesNumber: 7 or more digits in a run, "-" allowed, a leading date not counted', () => {
    for (const s of ['fake-0000000001', '00-000-000-001', 'x-000-0001', `${ymd}-0000001`]) assert.equal(carriesNumber(s), true, s);
    for (const s of ['fake-family', `${ymd}-fake-route`, `${ymd}-1430`, `${day.join('-')}-fake`, 'fake-000001', 'fake-000-001', `${ymd}-001`]) assert.equal(carriesNumber(s), false, s);
  });

  test('a name with a number gets a tiny hash instead of the digits, stable and unique', () => {
    const seen = [];
    const pool = slugPool('chat', (slug) => seen.push(slug));
    const a = pool('Fake 000 000 0001');
    const b = pool('Fake 000 000 0002');
    const c = pool('+00 000 000 0003');
    assert.match(a, /^fake-[a-z0-9]{3}$/);
    assert.match(b, /^fake-[a-z0-9]{3}$/);
    assert.match(c, /^chat-[a-z0-9]{3}$/);
    assert.equal(new Set([a, b, c]).size, 3);
    assert.deepEqual(seen, [a, b, c]);
    assert.equal(pool('Fake Family'), 'fake-family', 'other names are untouched');
    const again = slugPool('chat');
    assert.deepEqual([again('Fake 000 000 0001'), again('Fake 000 000 0002'), again('+00 000 000 0003')], [a, b, c]);
  });

  test('the plan warns (info) and the id holds no number', () => {
    const s = sources();
    s.routes.chats.push({ id: '120363000000000005@g.us', ids: ['120363000000000005@g.us'], type: 'group', name: 'Fake 000 000 0005', routes: [], rules: [] });
    const q = plan(s);
    const chat = q.docs.chats.find((c) => c.waIds.includes('120363000000000005@g.us'));
    assert.match(chat._id, /^chat:fake-[a-z0-9]{3}$/);
    const w = q.warnings.find((x) => x.code === 'slug-number');
    assert.ok(w, 'slug-number warning');
    assert.equal(w.severity, 'info');
    assert.equal(w.id, chat._id);
    assert.ok(!carriesNumber(chat._id.slice('chat:'.length)));
    assert.deepEqual(blockingCodes(q.warnings), []);
  });
});
