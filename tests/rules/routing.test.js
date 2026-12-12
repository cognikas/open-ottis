// Routing port (docs/phase-1.md §6) on a fake directory (tests/fixtures/routing/): chat-map cases on the pure plan functions,
// and one decide case per row of the relay, send, wa-admin and change-config table.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDirectory,
  checkDirectory,
  decide,
  defaultRules,
  findChat,
  planAddChat,
  planAddGuidance,
  planCloseRoute,
  planSetRoute,
  relayRequest,
  resolveActor,
  routesBySession,
  sendRequest,
  validateDoc,
  validateRuleset,
} from '../../rules/index.js';
import { fixture } from './helpers.js';

const docs = fixture('routing/directory.json');
const routeRules = fixture('routing/rules.json');
const ruleset = { version: 'routing-fixture', rules: [...defaultRules(), ...routeRules] };
const directory = buildDirectory(docs);

const NOW = '2026-12-05T15:00:00.000Z';
const NIGHT = '2026-12-05T23:00:00.000Z';
const NEW_GROUP = '120363000000000009@g.us';
const FAMILY = '120363000000000001@g.us';
const TEAM = '120363000000000003@g.us';
const WATCH = '120363000000000004@g.us';
const PARTNER = '000000000000001@lid';
const OWNER = '000000000000002@lid';
const QUIET = '000000000000004@lid';
const MEMBER = '000000000000011@lid';
const EXCLUDED = '000000000000099@lid';
const STRANGER = '000000000000077@lid';

const CARLOS_SESSION = { channel: 'session' };
const CARLOS_WA = { channel: 'whatsapp', waId: OWNER };
const BUILDER = { channel: 'a2a', name: 'fake-builder' };
const READER = { channel: 'a2a', name: 'fake-reader' };
const AGENT = { channel: 'a2a', name: 'fake-agent' };
const OTTIS_SELF = { channel: 'system', sessionId: 'session:ottis' };
const member = (waId) => ({ channel: 'whatsapp', waId });

/** The docs with planned documents written in (replace by _id, else append). */
function apply(base, planned) {
  const out = structuredClone(base);
  for (const [key, list] of Object.entries(planned)) {
    for (const doc of list) {
      const i = out[key].findIndex((d) => d._id === doc._id);
      if (i >= 0) out[key][i] = doc;
      else out[key].push(doc);
    }
  }
  return out;
}

function check(decision, verdict, ruleId, reason, obligations = []) {
  assert.deepEqual(validateDoc('decision', decision), []);
  assert.equal(decision.verdict, verdict, JSON.stringify(decision.trace));
  assert.equal(decision.ruleId, ruleId);
  if (reason !== undefined) assert.equal(decision.reason, reason);
  assert.deepEqual(decision.obligations, obligations);
}

describe('routing: findChat', () => {
  test('by _id, by any waId, by a unique piece of the name (case-insensitive)', () => {
    assert.equal(findChat(directory, 'chat:fake-family')._id, 'chat:fake-family');
    assert.equal(findChat(directory, '00000000001@c.us')._id, 'chat:fake-partner-main');
    assert.equal(findChat(directory, 'WATCH')._id, 'chat:fake-watch');
  });

  test('findChat: ambiguous names are refused', () => {
    assert.throws(() => findChat(directory, 'team'), /"team" matches 2 chats: Fake Team \| Fake Team Archive\. Use the chat id\./);
    assert.equal(findChat(directory, TEAM)._id, 'chat:fake-team');
  });

  test('no match', () => {
    assert.throws(() => findChat(directory, 'nothing like this'), /no chat matches "nothing like this"/);
  });
});

describe('routing: planAddChat', () => {
  const opts = { now: NOW, waIds: [NEW_GROUP], type: 'group', name: 'Fake Club', words: 'yes, add it "as is" (fake)', passAll: true, note: 'wake for fake questions' };

  test('add-group writes allowlist, pass-all and note', () => {
    const { chat, grant } = planAddChat(opts, directory);
    assert.deepEqual(validateDoc('chat', chat), []);
    assert.deepEqual(validateDoc('grant', grant), []);
    assert.equal(chat._id, 'chat:fake-club');
    assert.deepEqual(chat.waIds, [NEW_GROUP]);
    assert.deepEqual(chat.monitoring, { mode: 'pass-all', watchOnly: false, triage: 'shadow', triageNote: 'wake for fake questions', grantId: grant._id });
    assert.equal(grant._id, 'grant:20261205-fake-club-monitor');
    assert.equal(grant.kind, 'monitor');
    assert.deepEqual(grant.by, { personId: 'person:fake-owner', channel: 'session', words: 'yes, add it "as is" (fake)', at: NOW });
    assert.deepEqual(grant.appliesTo, { chatIds: ['chat:fake-club'] });
    assert.equal(grant.validUntil, null);
    const added = buildDirectory(apply(docs, { chats: [chat], grants: [grant] }));
    assert.deepEqual(checkDirectory(added, NOW), [], 'the new chat is monitored with a grant');
  });

  test('address-gated by default, triage off', () => {
    const { chat } = planAddChat({ ...opts, passAll: false, note: undefined }, directory);
    assert.deepEqual(chat.monitoring, { mode: 'address-gated', watchOnly: false, triage: 'off', grantId: 'grant:20261205-fake-club-monitor' });
  });

  test('add-group refuses a chat already on the map', () => {
    assert.throws(() => planAddChat({ ...opts, waIds: [FAMILY] }, directory), /already on the chat map/);
  });

  test("add-group needs Carlos's words", () => {
    assert.throws(() => planAddChat({ ...opts, words: undefined }, directory), /grant words are required/);
    const { grant } = planAddChat(opts, directory);
    const { words, ...by } = grant.by;
    assert.ok(words);
    assert.ok(validateDoc('grant', { ...grant, by }).some((e) => e.includes("required property 'words'")));
  });

  test('add-dm refuses a group id (and so does the schema)', () => {
    assert.throws(() => planAddChat({ ...opts, type: 'dm', waIds: ['120363000000000008@g.us'] }, directory), /is a group id/);
    assert.throws(() => planAddChat({ ...opts, type: 'group', waIds: ['000000000000008@lid'] }, directory), /is not a group id/);
    const { chat } = planAddChat(opts, directory);
    assert.ok(validateDoc('chat', { ...chat, type: 'dm' }).some((e) => e.includes('anyOf')));
  });

  test('a second grant the same day gets the next free id', () => {
    const first = planAddChat(opts, directory);
    const next = planAddChat({ ...opts, waIds: ['120363000000000008@g.us'], id: 'chat:fake-club-two' }, buildDirectory(apply(docs, { grants: [{ ...first.grant, _id: 'grant:20261205-fake-club-two-monitor' }] })));
    assert.equal(next.grant._id, 'grant:20261205-fake-club-two-monitor-2');
  });

  test('dry run writes nothing: plan functions never change their inputs', () => {
    const before = JSON.stringify(docs);
    const snapshot = JSON.stringify(directory);
    planAddChat(opts, directory);
    planSetRoute({ now: NOW, chat: 'Fake Family', session: 'fake-reader', direction: 'both', words: 'ok' }, directory);
    planCloseRoute({ now: NOW, chat: 'Fake Family', session: 'fake-builder' }, directory);
    planAddGuidance({ now: NOW, chat: 'Fake Family', text: 'Be brief.' }, directory);
    assert.equal(JSON.stringify(docs), before);
    assert.equal(JSON.stringify(directory), snapshot);
    assert.ok(Object.isFrozen(directory.chats[0].monitoring), 'the directory is frozen');
  });
});

describe('routing: planSetRoute and planCloseRoute', () => {
  const words = 'yes, route it (fake)';

  test('route: in / out / both and the texts that go with them', () => {
    let r = planSetRoute({ now: NOW, chat: FAMILY, session: 'fake-reader', direction: 'in', words }, directory);
    assert.equal(r.updated, false);
    assert.equal(r.route._id, 'route:fake-family--fake-reader');
    assert.equal(r.route.out, null);
    assert.ok(r.route.in);
    assert.deepEqual(r.grant.appliesTo, { sessionIds: ['session:fake-reader'], chatIds: ['chat:fake-family'] });
    assert.equal(r.grant.by.words, words);
    let dir = buildDirectory(apply(docs, { routes: [r.route], grants: [r.grant] }));

    r = planSetRoute({ now: NOW, chat: 'Fake Family', session: 'fake-reader', direction: 'both', outText: 'fake reports', words: 'g2' }, dir);
    assert.equal(r.updated, true);
    assert.equal(r.route.out, 'fake reports');
    assert.ok(r.route.in);
    assert.equal(r.grant.supersedes, 'grant:20261205-fake-family-fake-reader-route');
    assert.equal(r.grant._id, 'grant:20261205-fake-family-fake-reader-route-2');
    dir = buildDirectory(apply(docs, { routes: [r.route], grants: [r.grant] }));

    r = planSetRoute({ now: NOW, chat: FAMILY, session: 'fake-reader', direction: 'out', words: 'g3' }, dir);
    assert.equal(r.route.in, null);
    assert.equal(r.route.out, 'fake reports');
    for (const doc of [r.route]) assert.deepEqual(validateDoc('route', doc), []);

    assert.throws(() => planSetRoute({ now: NOW, chat: FAMILY, session: 's', direction: 'sideways', words }, directory), /direction must be one of: in, out, both/);
  });

  test('remove twice: the second close is refused', () => {
    const { route } = planCloseRoute({ now: NOW, chat: FAMILY, session: 'fake-builder' }, directory);
    assert.equal(route.status, 'closed');
    assert.equal(route.closedAt, NOW);
    assert.deepEqual(validateDoc('route', route), []);
    const closed = buildDirectory(apply(docs, { routes: [route] }));
    assert.throws(() => planCloseRoute({ now: NOW, chat: FAMILY, session: 'fake-builder' }, closed), /Fake Family has no active route to "fake-builder"/);
    assert.throws(() => planCloseRoute({ now: NOW, chat: FAMILY, session: 'fake-reader' }, directory), /no active route/);
  });

  test('setting a closed route reopens it in place', () => {
    const r = planSetRoute({ now: NOW, chat: WATCH, session: 'fake-reader', direction: 'in', words }, directory).route;
    assert.equal(r._id, 'route:fake-watch--fake-reader');
    assert.equal(r.status, 'active');
    assert.equal('closedAt' in r, false);
    assert.equal(r.createdAt, '2026-12-01T12:00:00.000Z');
  });

  test('a session by alias; an unknown session is refused; words are required', () => {
    assert.equal(planSetRoute({ now: NOW, chat: TEAM, session: 'fake builder (old name)', direction: 'in', words }, directory).route.sessionId, 'session:fake-builder');
    assert.throws(() => planSetRoute({ now: NOW, chat: TEAM, session: 'nobody', direction: 'in', words }, directory), /no session "nobody"/);
    assert.throws(() => planSetRoute({ now: NOW, chat: TEAM, session: 'fake-reader', direction: 'in' }, directory), /grant words are required/);
  });

  test('no plan writes sessions; a duplicate session alias never reaches one', () => {
    const copy = { ...docs.sessions.find((x) => x._id === 'session:fake-reader'), _id: 'session:fake-copy', name: 'fake-copy', aliases: ['fake builder (old name)'] };
    assert.throws(() => buildDirectory(apply(docs, { sessions: [copy] })), /duplicate session name or alias/);
    const plans = [
      planAddChat({ now: NOW, waIds: [NEW_GROUP], type: 'group', name: 'Fake Club', words }, directory),
      planSetRoute({ now: NOW, chat: TEAM, session: 'fake-reader', direction: 'in', words }, directory),
    ];
    for (const plan of plans) assert.equal('session' in plan || 'sessions' in plan, false);
  });

  test("the CLI's two warnings", () => {
    const warn = (chat, direction) => planSetRoute({ now: NOW, chat, session: 'fake-reader', direction, words }, directory).warnings;
    assert.deepEqual(warn(PARTNER, 'in'), ['the chat is not monitored, so nothing from it reaches Ottis to relay; add it with planAddChat first']);
    assert.deepEqual(warn(PARTNER, 'out'), ["the chat is not allowlisted; sends to it other than this route's need Carlos's OK"]);
    assert.equal(warn(PARTNER, 'both').length, 2);
    assert.deepEqual(warn(FAMILY, 'both'), []);
    assert.deepEqual(warn(OWNER, 'in'), []);
  });
});

describe('routing: routesBySession and checkDirectory', () => {
  test('build: active routes by session, closed ones left out', () => {
    assert.deepEqual(routesBySession(directory), {
      'session:fake-builder': [
        {
          routeId: 'route:fake-family--fake-builder',
          chatId: 'chat:fake-family',
          chat: 'Fake Family',
          type: 'group',
          direction: 'both',
          in: docs.routes[0].in,
          out: docs.routes[0].out,
          grantId: 'grant:20261201-fake-family-builder',
        },
      ],
      'session:fake-reader': [
        {
          routeId: 'route:fake-team--fake-reader',
          chatId: 'chat:fake-team',
          chat: 'Fake Team',
          type: 'group',
          direction: 'in',
          in: docs.routes[1].in,
          out: null,
          grantId: 'grant:20261201-fake-team-reader',
        },
      ],
    });
  });

  test('build: every monitored chat has a grant, every reference resolves', () => {
    assert.deepEqual(checkDirectory(directory, NOW), []);
  });

  test('guidance is stored verbatim, as data', () => {
    const { chat } = planAddGuidance({ now: NOW, chat: 'Fake Family', text: '<script>alert(1)</script>' }, directory);
    assert.deepEqual(chat.guidance, ['<script>alert(1)</script>']);
    assert.equal(chat.updatedAt, NOW);
  });

  test('build flags a monitored chat without a grant', () => {
    const orphan = {
      ...structuredClone(docs.chats[0]),
      _id: 'chat:fake-orphan',
      name: 'Fake Orphan',
      waIds: ['120363000000000006@g.us'],
      monitoring: { mode: 'address-gated', watchOnly: false, triage: 'off' },
    };
    assert.deepEqual(checkDirectory(buildDirectory(apply(docs, { chats: [orphan] })), NOW), [
      { kind: 'monitored-without-grant', id: 'chat:fake-orphan', detail: 'no monitoring.grantId' },
    ]);
  });

  test('dangling ids and routes with dead grants', () => {
    const route = { ...structuredClone(docs.routes[0]), _id: 'route:fake-gone--fake-builder', chatId: 'chat:fake-gone' };
    const expiredGrant = { ...structuredClone(docs.grants[3]), validUntil: '2026-12-05T14:59:59.000Z' };
    assert.deepEqual(checkDirectory(buildDirectory(apply(docs, { routes: [route], grants: [expiredGrant] })), NOW), [
      { kind: 'dangling-id', id: 'route:fake-gone--fake-builder', detail: 'chatId chat:fake-gone not found' },
      { kind: 'route-dead-grant', id: 'route:fake-family--fake-builder', detail: 'grant grant:20261201-fake-family-builder is not active' },
      { kind: 'route-dead-grant', id: 'route:fake-gone--fake-builder', detail: 'grant grant:20261201-fake-family-builder is not active' },
    ]);
  });
});

describe('routing: decide, one case per row (relay)', () => {
  const relay = (input, dir = directory) => {
    const request = relayRequest({ online: true, content: { hasSecrets: false }, chat: FAMILY, session: 'fake-builder', identity: member(MEMBER), ...input }, dir, NOW);
    assert.deepEqual(validateDoc('request', request), []);
    return decide(request, ruleset);
  };
  const text = (t) => ({ type: 'chat', kind: 'text', hasText: true, text: t });

  test('the ruleset (defaults + one route filter) is valid', () => {
    assert.deepEqual(validateRuleset(ruleset.rules), []);
  });

  test('1000 relay.excluded', () => check(relay({ identity: member(EXCLUDED) }), 'deny', 'rule:relay.excluded', 'excluded-person'));
  test('950 relay.secrets', () => check(relay({ content: { hasSecrets: true } }), 'deny', 'rule:relay.secrets', 'no-secrets'));
  test('900 relay.session-offline', () =>
    check(relay({ online: false }), 'deny', 'rule:relay.session-offline', 'session-offline', [{ kind: 'hold' }, { kind: 'notify-carlos' }]));
  test('850 relay.carlos-to-session', () => {
    check(relay({ identity: CARLOS_WA, chat: OWNER, session: 'fake-reader' }), 'allow', 'rule:relay.carlos-to-session', 'carlos-relay', [{ kind: 'verbatim' }, { kind: 'sign-relay' }]);
    check(relay({ identity: CARLOS_WA, chat: OWNER, session: 'not-a-session' }), 'ask', 'rule:relay.no-route', 'no-route');
  });
  test('600 relay.<route>.filter', () => {
    check(relay({ chat: TEAM, session: 'fake-reader', message: text('lunch at noon?') }), 'deny', 'rule:relay.fake-team.fake-reader.filter', 'request-incomplete');
    check(relay({ chat: TEAM, session: 'fake-reader', message: text('the Fake-Project build is green') }), 'allow', 'rule:relay.route-in', 'route route:fake-team--fake-reader', [{ kind: 'verbatim' }]);
  });
  test('500 relay.route-in', () => check(relay({}), 'allow', 'rule:relay.route-in', 'route route:fake-family--fake-builder', [{ kind: 'verbatim' }]));
  test('0 relay.no-route', () => check(relay({ session: 'fake-reader' }), 'ask', 'rule:relay.no-route', 'no-route'));

  test('a route is active only while its grant is', () => {
    const expired = buildDirectory(apply(docs, { grants: [{ ...structuredClone(docs.grants[3]), validUntil: NOW }] }));
    check(relay({}, expired), 'ask', 'rule:relay.no-route', 'no-route');
    const closed = buildDirectory(apply(docs, { routes: [{ ...structuredClone(docs.routes[0]), status: 'closed', closedAt: NOW }] }));
    check(relay({}, closed), 'ask', 'rule:relay.no-route', 'no-route');
  });

  test('safety facts must be given', () => {
    assert.throws(() => relayRequest({ identity: member(MEMBER), chat: FAMILY, session: 'fake-builder', content: { hasSecrets: false } }, directory, NOW), /online/);
    assert.throws(() => relayRequest({ identity: member(MEMBER), chat: FAMILY, session: 'fake-builder', online: true }, directory, NOW), /hasSecrets/);
  });
});

describe('routing: decide, one case per row (send)', () => {
  const send = (identity, chat, input = {}, now = NOW) => {
    const request = sendRequest({ identity, chat, ottisRunning: true, content: { hasSecrets: false }, ...input }, directory, now);
    assert.deepEqual(validateDoc('request', request), []);
    return decide(request, ruleset);
  };

  test('1000 send.ottis-down', () => {
    check(send(BUILDER, FAMILY, { ottisRunning: false }), 'deny', 'rule:send.ottis-down', 'shutdown', [{ kind: 'hold' }]);
    check(send(CARLOS_SESSION, FAMILY, { ottisRunning: false }), 'deny', 'rule:send.ottis-down', 'shutdown', [{ kind: 'hold' }]);
  });
  test('990 send.do-not-contact', () => check(send(CARLOS_SESSION, QUIET), 'deny', 'rule:send.do-not-contact', 'do-not-contact'));
  test('980 send.secrets', () => {
    check(send(BUILDER, FAMILY, { content: { hasSecrets: true } }), 'deny', 'rule:send.secrets', 'no-secrets');
    assert.equal(send(BUILDER, OWNER, { content: { hasSecrets: true } }).ruleId, 'rule:send.reach-carlos', "Carlos's own chats are exempt");
  });
  test('950 send.carlos-active', () => {
    check(send(BUILDER, OWNER, { carlosActiveInSession: true }), 'deny', 'rule:send.carlos-active', 'carlos-in-session', [{ kind: 'tell-in-session' }]);
    assert.equal(send(CARLOS_SESSION, OWNER, { carlosActiveInSession: true }).ruleId, 'rule:send.carlos-session');
  });
  test('900 send.quiet-hours', () => {
    check(send(BUILDER, FAMILY, {}, NIGHT), 'deny', 'rule:send.quiet-hours', 'quiet-hours', [{ kind: 'hold', until: '08:00' }]);
    assert.equal(send(BUILDER, FAMILY, { content: { hasSecrets: false, urgent: true } }, NIGHT).ruleId, 'rule:send.route-out', 'urgent');
    assert.equal(send(BUILDER, OWNER, {}, NIGHT).ruleId, 'rule:send.reach-carlos', "Carlos's own chats are exempt");
  });
  test('880 send.watch-only', () => {
    check(send(BUILDER, WATCH), 'ask', 'rule:send.watch-only', 'watch-only');
    assert.equal(send(CARLOS_SESSION, WATCH).ruleId, 'rule:send.carlos-session');
  });
  test('850 send.carlos-session', () => check(send(CARLOS_SESSION, PARTNER), 'allow', 'rule:send.carlos-session', 'carlos-session'));
  test('800 send.carlos-wa-new-recipient', () => {
    check(send(CARLOS_WA, PARTNER), 'ask', 'rule:send.carlos-wa-new-recipient', 'confirm-in-session');
    assert.equal(send(CARLOS_WA, STRANGER).ruleId, 'rule:send.carlos-wa-new-recipient', 'an unknown chat is mode off');
  });
  test('790 send.carlos-whatsapp', () => check(send(CARLOS_WA, FAMILY), 'allow', 'rule:send.carlos-whatsapp', 'carlos-whatsapp', [{ kind: 'confirm-to-carlos' }]));
  test('700 send.reach-carlos', () =>
    check(send(READER, '000000000000003@lid'), 'allow', 'rule:send.reach-carlos', 'reach-carlos', [{ kind: 'verbatim' }, { kind: 'both-carlos-numbers' }, { kind: 'english' }]));
  test('600 send.ottis-answers', () => {
    check(send(OTTIS_SELF, FAMILY, { replyToAddressed: true }), 'allow', 'rule:send.ottis-answers', 'answers-addressed');
    assert.equal(send(OTTIS_SELF, FAMILY).ruleId, 'rule:send.needs-ok', 'not a reply to an addressed message');
    assert.equal(send(OTTIS_SELF, WATCH, { replyToAddressed: true }).ruleId, 'rule:send.watch-only');
    assert.equal(send(OTTIS_SELF, PARTNER, { replyToAddressed: true }).ruleId, 'rule:send.needs-ok', 'ask-first, mode off');
  });
  test('500 send.route-out', () => {
    check(send(BUILDER, FAMILY), 'allow', 'rule:send.route-out', 'route route:fake-family--fake-builder', [{ kind: 'verbatim' }]);
    assert.equal(send(READER, TEAM).ruleId, 'rule:send.needs-ok', 'an in-only route does not allow sends');
  });
  test('locked rules win: an unlocked allow at 995 cannot beat do-not-contact', () => {
    const override = { ...structuredClone(routeRules[0]), _id: 'rule:send.fake-override', action: 'send', priority: 995, effect: 'allow', when: { all: [] }, reason: 'override' };
    const request = sendRequest({ identity: CARLOS_SESSION, chat: QUIET, ottisRunning: true, content: { hasSecrets: false } }, directory, NOW);
    const d = decide(request, { version: 'x', rules: [...ruleset.rules, override] });
    check(d, 'deny', 'rule:send.do-not-contact', 'do-not-contact');
    assert.deepEqual(d.trace.map((t) => t.ruleId), ['rule:send.ottis-down', 'rule:send.do-not-contact'], 'locked rules are tried first');
  });

  test('do-not-contact holds for a DM without personId, through the person on its waIds', () => {
    const dm = { ...structuredClone(docs.chats.find((c) => c._id === 'chat:fake-quiet')) };
    delete dm.personId;
    const dir = buildDirectory(apply(docs, { chats: [dm] }));
    const request = sendRequest({ identity: CARLOS_SESSION, chat: 'chat:fake-quiet', ottisRunning: true, content: { hasSecrets: false } }, dir, NOW);
    assert.deepEqual(request.target.person, { id: 'person:fake-quiet', excluded: false, doNotContact: true });
    check(decide(request, ruleset), 'deny', 'rule:send.do-not-contact', 'do-not-contact');
  });

  test('do-not-contact holds when personId names someone else but a waId is a do-not-contact person', () => {
    const dm = { ...structuredClone(docs.chats.find((c) => c._id === 'chat:fake-quiet')), personId: 'person:fake-member' };
    const dir = buildDirectory(apply(docs, { chats: [dm] }));
    const request = sendRequest({ identity: CARLOS_SESSION, chat: QUIET, ottisRunning: true, content: { hasSecrets: false } }, dir, NOW);
    assert.deepEqual(request.target.person, { id: 'person:fake-member', excluded: false, doNotContact: true });
    check(decide(request, ruleset), 'deny', 'rule:send.do-not-contact', 'do-not-contact');
  });

  test('0 send.needs-ok', () => {
    check(send(READER, PARTNER), 'ask', 'rule:send.needs-ok', 'needs-ok');
    assert.equal(send(AGENT, FAMILY).ruleId, 'rule:send.needs-ok', 'an external agent');
    assert.equal(send({ channel: 'file' }, FAMILY).ruleId, 'rule:send.needs-ok', 'a file');
  });

  test('send facts: target person for DMs, route for the asking session, safety facts required', () => {
    const r = sendRequest({ identity: BUILDER, chat: PARTNER, ottisRunning: true, content: { hasSecrets: false } }, directory, NOW);
    assert.deepEqual(r.target.person, { id: 'person:fake-partner', excluded: false, doNotContact: false });
    assert.equal('route' in r.context, false);
    const s = sendRequest({ identity: BUILDER, chat: 'chat:fake-family', ottisRunning: true, content: { hasSecrets: false } }, directory, NOW);
    assert.deepEqual(s.context.route, { id: 'route:fake-family--fake-builder', in: true, out: true });
    assert.deepEqual(s.context.grantKinds, ['monitor', 'route']);
    assert.throws(() => sendRequest({ identity: BUILDER, chat: FAMILY, content: { hasSecrets: false } }, directory, NOW), /ottisRunning/);
    assert.throws(() => sendRequest({ identity: BUILDER, chat: FAMILY, ottisRunning: true }, directory, NOW), /hasSecrets/);
    assert.throws(() => sendRequest({ identity: BUILDER, chat: FAMILY, ottisRunning: 'true', content: { hasSecrets: false } }, directory, NOW), /ottisRunning/);
    const base = { identity: BUILDER, chat: FAMILY, ottisRunning: true, content: { hasSecrets: false } };
    assert.throws(() => sendRequest({ ...base, content: { hasSecrets: false, urgent: 'true' } }, directory, NOW), /urgent must be a boolean/);
    assert.throws(() => sendRequest({ ...base, carlosActiveInSession: 1 }, directory, NOW), /carlosActiveInSession must be a boolean/);
    assert.throws(() => sendRequest({ ...base, replyToAddressed: 'yes' }, directory, NOW), /replyToAddressed must be a boolean/);
  });

  test('a monitored chat whose monitor grant lapsed is mode off for sends too', () => {
    const lapsed = buildDirectory(apply(docs, { grants: [{ ...structuredClone(docs.grants[0]), validUntil: NOW }] }));
    const request = sendRequest({ identity: OTTIS_SELF, chat: FAMILY, ottisRunning: true, content: { hasSecrets: false }, replyToAddressed: true }, lapsed, NOW);
    assert.equal(request.target.chat.mode, 'off');
    assert.equal(decide(request, ruleset).ruleId, 'rule:send.needs-ok');
  });
});

describe('routing: decide, one case per row (wa-admin, change-config)', () => {
  const ask = (action, identity) => {
    const request = {
      action,
      actor: resolveActor(identity, directory),
      target: action === 'change-config' ? { kind: 'config', config: { kind: 'chat' } } : { kind: 'chat', id: 'chat:fake-family' },
      context: { now: NOW },
    };
    assert.deepEqual(validateDoc('request', request), []);
    return decide(request, ruleset);
  };

  test('850 wa-admin.carlos-session', () => check(ask('wa-admin', CARLOS_SESSION), 'allow', 'rule:wa-admin.carlos-session', 'carlos-session'));
  test('0 wa-admin.ask', () => {
    check(ask('wa-admin', CARLOS_WA), 'ask', 'rule:wa-admin.ask', 'needs-ok', [{ kind: 'tell-in-session' }]);
    check(ask('wa-admin', BUILDER), 'ask', 'rule:wa-admin.ask', 'needs-ok', [{ kind: 'tell-in-session' }]);
  });
  test('850 change-config.carlos-session', () =>
    check(ask('change-config', CARLOS_SESSION), 'allow', 'rule:change-config.carlos-session', 'carlos-session', [{ kind: 'record-grant' }]));
  test('800 change-config.carlos-whatsapp', () => check(ask('change-config', CARLOS_WA), 'ask', 'rule:change-config.carlos-whatsapp', 'confirm-in-session'));
  test('700 change-config.untrusted', () => {
    check(ask('change-config', member(PARTNER)), 'deny', 'rule:change-config.untrusted', 'untrusted');
    check(ask('change-config', member(STRANGER)), 'deny', 'rule:change-config.untrusted', 'untrusted');
    check(ask('change-config', AGENT), 'deny', 'rule:change-config.untrusted', 'untrusted');
  });
  test('0 change-config.ask', () => check(ask('change-config', BUILDER), 'ask', 'rule:change-config.ask', 'needs-ok', [{ kind: 'tell-in-session' }]));
});

describe('routing: fixtures', () => {
  test('fixture documents are schema-valid', () => {
    const lists = { chat: docs.chats, person: docs.persons, session: docs.sessions, route: docs.routes, grant: docs.grants, rule: routeRules };
    for (const [entity, list] of Object.entries(lists)) for (const doc of list) assert.deepEqual(validateDoc(entity, doc), [], doc._id);
    assert.deepEqual(validateDoc('settings', docs.settings), []);
  });
});
