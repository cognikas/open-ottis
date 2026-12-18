// Gate port (docs/phase-1.md section 5): today's test-gate.js cases, same names, verdicts
// (pass -> allow, drop -> deny) and reasons, plus the deciding rule, on a fake directory
// (tests/fixtures/gate/). Message bodies are fake text that takes the same branch. The ruleset is
// the default wake and deliver rules with the seeded values pinned to fake ones
// (tests/fixtures/gate/seeded-rules.json).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDirectory,
  decide,
  defaultRules,
  deliverRequest,
  isCaptionedImage,
  isTrivial,
  messageKey,
  toSeconds,
  validateDoc,
  wakeRequest,
} from '../../rules/index.js';
import { fixture } from './helpers.js';

const docs = fixture('gate/directory.json');
const seeded = new Map(fixture('gate/seeded-rules.json').map((r) => [r._id, r]));
const ruleset = {
  version: 'gate-fixture',
  rules: [...defaultRules('wake'), ...defaultRules('deliver')].map((r) => seeded.get(r._id) ?? r),
};
const directory = buildDirectory(docs);
const withGrants = (map) => buildDirectory({ ...docs, grants: docs.grants.map(map) });
// The same directory once the impersonation window has ended (valid until now - 1 s).
const expired = withGrants((g) => (g.kind === 'impersonation-test' ? { ...g, validUntil: '2026-12-05T12:59:59.000Z' } : g));

const NOW = '2026-12-05T13:00:00.000Z';
const now = Date.parse(NOW) / 1000;
const GROUP = '120363000000000001@g.us'; // address-gated
const GROUP_TWO = '120363000000000003@g.us'; // address-gated
const UNLISTED = '120363000000000002@g.us';
const OTTIS = '000000000000010@lid';
const OWNER = '000000000000002@lid';
const MEMBER = '000000000000011@lid';
const FOLLOWER = '000000000000012@lid';
const OTHER = '000000000000013@lid';
const EXCLUDED_LID = '000000000000099@lid';
const EXCLUDED_CUS = '00000000098@c.us';
const EXCLUDED_TWO_LID = '000000000000098@lid'; // the same excluded person as EXCLUDED_CUS
const TESTER = '000000000000020@lid'; // impersonation-test DM
const PASSALL = '000000000000030@lid'; // pass-all DM
const OTTIS_MSG = `true_${GROUP}_AAAA00000000000000000001_${OTTIS}`;
const OWNER_MSG = `true_${GROUP}_AAAA00000000000000000002_${OTTIS}`; // typed by the owner, not by Ottis

const ctx = { sentKeys: new Set([messageKey(OTTIS_MSG)]) };
const base = { chatId: GROUP, fromMe: false, type: 'text', timestamp: now - 5, author: MEMBER };
const followCtx = { ...ctx, isFollowUp: (chatId, sender) => chatId === GROUP && sender === FOLLOWER };
const tester = { ...base, chatId: TESTER, author: undefined, from: TESTER };
const passall = { ...base, chatId: PASSALL, author: undefined, from: PASSALL };

const build = (msg, c = ctx, dir = directory) => wakeRequest({ msg, ...c }, dir, NOW);

function wake(msg, c = ctx, dir = directory) {
  const request = build(msg, c, dir);
  assert.deepEqual(validateDoc('request', request), [], 'the builder returns a valid request');
  const decision = decide(request, ruleset);
  assert.deepEqual(validateDoc('decision', decision), [], 'decide returns a valid decision');
  return decision;
}

// [name, message, verdict, rule (rule:wake.<rule>), reason, input?, directory?]
const groups = {
  base: [
    ['greets Claude by role', { ...base, body: 'fakebot, good morning to the group' }, 'allow', 'named', 'named'],
    ['names Claude', { ...base, body: 'Ottis, can you sum up the thread?' }, 'allow', 'named', 'named'],
    ['replies to a Claude message', { ...base, body: 'Thanks, that fake table helps', quotedMessage: { id: `false_${GROUP}_AAAA00000000000000000001_${OTTIS}` } }, 'allow', 'reply-to-ottis', 'reply-to-claude'],
    ['short reply to Claude still passes', { ...base, body: 'Sounds good 👍', quotedMessage: { id: OTTIS_MSG } }, 'allow', 'reply-to-ottis', 'reply-to-claude'],
    ['laugh reply to Claude is trivial', { ...base, body: 'hahaha', quotedMessage: { id: OTTIS_MSG } }, 'deny', 'trivial', 'trivial'],
    ['emoji-only is trivial', { ...base, body: '👏👏' }, 'deny', 'trivial', 'trivial'],
    ['sticker is ignored', { ...base, type: 'sticker', body: '', quotedMessage: { id: OTTIS_MSG } }, 'deny', 'non-text', 'non-text:sticker'],
    ['"fakebotty" is not "fakebot"', { ...base, body: 'fakebotty is the name of my fake cat' }, 'deny', 'not-addressed', 'not-addressed'],
    ['reply to Carlos (not Claude)', { ...base, body: 'haha, see you at the fake meeting', quotedMessage: { id: OWNER_MSG } }, 'deny', 'not-addressed', 'not-addressed'],
    ['other chat is dropped', { ...base, chatId: UNLISTED, body: 'ottis, fake ping' }, 'deny', 'not-monitored', 'not-allowlisted'],
    ['our own message', { ...base, fromMe: true, body: 'ottis, fake ping' }, 'deny', 'from-me', 'from-me'],
    ['replayed old message', { ...base, timestamp: now - 3600, body: 'ottis, fake ping' }, 'deny', 'stale', 'stale'],
    ['ms timestamps work', { ...base, timestamp: (now - 5) * 1000, body: 'ottis, fake ping' }, 'allow', 'named', 'named'],
  ],
  // Conversation window: the tracker says FOLLOWER is mid-conversation; others are not.
  'follow-up': [
    ['follow-up without the name passes', { ...base, author: FOLLOWER, body: 'And what about the second option?' }, 'allow', 'follow-up', 'follow-up', followCtx],
    ['someone else without the name is dropped', { ...base, author: OTHER, body: 'any news on the schedule?' }, 'deny', 'not-addressed', 'not-addressed', followCtx],
    ['follow-up still skips stickers', { ...base, author: FOLLOWER, type: 'sticker', body: '' }, 'deny', 'non-text', 'non-text:sticker', followCtx],
    ['follow-up still skips laughs', { ...base, author: FOLLOWER, body: 'hahaha' }, 'deny', 'trivial', 'trivial', followCtx],
    ['the name still wins over follow-up', { ...base, author: FOLLOWER, body: 'Fakebot, quick check on the list' }, 'allow', 'named', 'named', followCtx],
  ],
  // People who asked not to be monitored: dropped everywhere, never audited.
  excluded: [
    ['excluded person in a monitored group', { ...base, author: EXCLUDED_LID, body: 'ottis, are you around?' }, 'deny', 'excluded-person', 'excluded-person'],
    ['excluded person in a DM (c.us id)', { ...base, chatId: EXCLUDED_CUS, author: undefined, from: EXCLUDED_CUS, body: 'fakebot?' }, 'deny', 'excluded-person', 'excluded-person'],
    ['ignored person in a chat that stays monitored', { ...base, chatId: GROUP_TWO, author: EXCLUDED_TWO_LID, body: 'Ottis, fake request here' }, 'deny', 'excluded-person', 'excluded-person'],
  ],
  // Consented impersonation test: every text in the test chat passes until the window ends.
  impersonation: [
    ['test chat passes without the name', { ...tester, body: 'did the fake parcel arrive?' }, 'allow', 'impersonation-test', 'impersonation-test'],
    ['test chat still skips laughs', { ...tester, body: 'hahaha' }, 'deny', 'trivial', 'trivial'],
    ['expired test window is back to normal', { ...tester, body: 'did the fake parcel arrive?' }, 'deny', 'not-addressed', 'not-addressed', ctx, expired],
    ['other chats are unaffected', { ...base, body: 'any news on the schedule?' }, 'deny', 'not-addressed', 'not-addressed'],
  ],
  // Pass-all chats: every text passes, trivial ones still don't.
  'pass-all': [
    ['pass-all chat passes without the name', { ...passall, body: 'can you check the fake invoice?' }, 'allow', 'pass-all', 'pass-all'],
    ['pass-all chat still skips laughs', { ...passall, body: 'hahaha' }, 'deny', 'trivial', 'trivial'],
    ['pass-all does not leak to other chats', { ...base, body: 'can you check the fake invoice?' }, 'deny', 'not-addressed', 'not-addressed'],
  ],
  // Images with a caption: the caption is gated like a text; bare images and other media are not.
  'captioned image': [
    ['captioned image naming Claude passes', { ...base, type: 'image', body: 'Fakebot, fake scan of page one' }, 'allow', 'named', 'named'],
    ['captioned image in a pass-all chat passes', { ...passall, type: 'image', body: 'Fake page two, final layout' }, 'allow', 'pass-all', 'pass-all'],
    ['captioned image not addressed is dropped', { ...base, type: 'image', body: 'photo from the fake event' }, 'deny', 'not-addressed', 'not-addressed'],
    ['captioned image with a laugh is trivial', { ...passall, type: 'image', body: 'hahaha' }, 'deny', 'trivial', 'trivial'],
    ['bare image is still ignored', { ...passall, type: 'image', body: '' }, 'deny', 'non-text', 'non-text:image'],
    ['video with a caption is still ignored', { ...passall, type: 'video', body: 'fake clip caption' }, 'deny', 'non-text', 'non-text:video'],
  ],
};

const assertDecision = (d, verdict, rule, reason) => {
  assert.equal(d.verdict, verdict, JSON.stringify(d.trace));
  assert.equal(d.ruleId, `rule:wake.${rule}`);
  assert.equal(d.reason, reason);
};

describe('gate: the test-gate.js cases', () => {
  test('34 cases: 13 base, 5 follow-up, 3 excluded, 4 impersonation, 3 pass-all, 6 captioned image', () => {
    assert.deepEqual(
      Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.length])),
      { base: 13, 'follow-up': 5, excluded: 3, impersonation: 4, 'pass-all': 3, 'captioned image': 6 },
    );
  });

  for (const [group, cases] of Object.entries(groups)) {
    describe(group, () => {
      for (const [name, msg, verdict, rule, reason, c, dir] of cases) {
        test(name, () => assertDecision(wake(msg, c, dir), verdict, rule, reason));
      }
    });
  }

  test('the excluded person is dropped, but the same message from a member still passes', () => {
    const msg = { ...base, chatId: GROUP_TWO, body: 'Ottis, fake request here' };
    assertDecision(wake({ ...msg, author: EXCLUDED_TWO_LID }), 'deny', 'excluded-person', 'excluded-person');
    assertDecision(wake({ ...msg, author: MEMBER }), 'allow', 'named', 'named');
  });

  test('isTrivial: a short text that is not a laugh is not trivial', () => {
    assert.equal(isTrivial('fine by me'), false);
  });

  test('isTrivial: which laughs count, and near-laughs fail fast up to the 64 KiB cap', () => {
    for (const t of ['jajaja', 'JAJA jeje', 'lol', 'lolllol', 'lol lol', 'xd :v', 'jsjs!!']) assert.equal(isTrivial(t), true, t);
    for (const t of ['lolol', 'lolo', 'ja ok']) assert.equal(isTrivial(t), false, t);
    const timed = (text) => {
      const t0 = performance.now();
      assert.equal(isTrivial(text), false);
      return performance.now() - t0;
    };
    // Short first: a backtracking regex takes about a second here, so it fails instead of hanging below.
    assert.ok(timed('loll'.repeat(26) + '#') < 50);
    for (const unit of ['loll', 'lol ', 'ja', 'l']) {
      assert.ok(timed(unit.repeat(Math.floor(65535 / unit.length)) + '#') < 250, unit);
    }
  });

  test('messageKey: the hex key of a serialized id', () => {
    assert.equal(messageKey(OTTIS_MSG), 'AAAA00000000000000000001');
  });
});

describe('gate: impersonation-test media', () => {
  test('media in the test chat wakes Ottis while the window is open', () => {
    assertDecision(wake({ ...tester, type: 'ptt', body: '' }), 'allow', 'impersonation-media', 'impersonation-test');
  });

  test('after the window, media is non-text again; unknown types never pass', () => {
    assertDecision(wake({ ...tester, type: 'ptt', body: '' }, ctx, expired), 'deny', 'non-text', 'non-text:ptt');
    assertDecision(wake({ ...tester, type: undefined, body: '' }), 'deny', 'non-text', 'non-text:unknown');
  });
});

describe('gate: monitoring needs an active monitor grant', () => {
  const named = { ...base, body: 'ottis, fake ping' };

  test('an expired monitor grant turns the chat off', () => {
    const dir = withGrants((g) => (g._id === 'grant:20261201-fake-group-monitor' ? { ...g, validUntil: '2026-12-05T12:59:59.000Z' } : g));
    assert.equal(build(named, ctx, dir).target.chat.mode, 'off');
    assertDecision(wake(named, ctx, dir), 'deny', 'not-monitored', 'not-allowlisted');
  });

  test('a revoked or missing monitor grant turns the chat off', () => {
    const revoked = withGrants((g) => (g._id === 'grant:20261201-fake-group-monitor' ? { ...g, status: 'revoked' } : g));
    assertDecision(wake(named, ctx, revoked), 'deny', 'not-monitored', 'not-allowlisted');
    const missing = buildDirectory({ ...docs, grants: docs.grants.filter((g) => g._id !== 'grant:20261201-fake-group-monitor') });
    assertDecision(wake(named, ctx, missing), 'deny', 'not-monitored', 'not-allowlisted');
    const noGrantId = buildDirectory({
      ...docs,
      chats: docs.chats.map((c) => (c._id === 'chat:fake-group' ? { ...c, monitoring: { mode: 'address-gated', watchOnly: false, triage: 'off' } } : c)),
    });
    assertDecision(wake(named, ctx, noGrantId), 'deny', 'not-monitored', 'not-allowlisted');
  });

  test('pass-all needs one too; carlos does not', () => {
    const dir = withGrants((g) => (g._id === 'grant:20261201-fake-passall-monitor' ? { ...g, validUntil: '2026-12-05T12:00:00.000Z' } : g));
    assertDecision(wake({ ...passall, body: 'can you check the fake invoice?' }, ctx, dir), 'deny', 'not-monitored', 'not-allowlisted');
    assert.equal(build({ chatId: OWNER, from: OWNER, type: 'chat', body: 'hi' }).target.chat.mode, 'carlos');
  });
});

describe('gate: Carlos chats (mode carlos)', () => {
  const owner = { chatId: OWNER, from: OWNER, fromMe: false, type: 'chat', timestamp: now - 5 };

  test('a text from Carlos wakes Ottis', () => {
    assertDecision(wake({ ...owner, body: 'can you check the fake list?' }), 'allow', 'carlos', 'carlos');
  });

  test('media from Carlos is dropped', () => {
    assertDecision(wake({ ...owner, type: 'ptt', body: '' }), 'deny', 'carlos-media', 'carlos-non-text');
  });

  test('a captioned image from Carlos wakes Ottis', () => {
    assertDecision(wake({ ...owner, type: 'image', body: 'fake caption' }), 'allow', 'carlos', 'carlos');
  });

  test('our own message in a Carlos chat does not wake Ottis (from-me is locked, so it decides first)', () => {
    assertDecision(wake({ ...owner, fromMe: true, body: 'fake text' }), 'deny', 'from-me', 'from-me');
  });

  // docs/phase-3.md §5: on the new instance fromMe is Ottis's own account
  test('rule:wake.from-me is a locked default, enabled', () => {
    const rule = defaultRules().find((r) => r._id === 'rule:wake.from-me');
    assert.deepEqual([rule.locked, rule.enabled, rule.effect], [true, true, 'deny']);
  });

  test('locked rules win: an excluded sender in a Carlos chat is dropped', () => {
    assertDecision(wake({ ...owner, author: EXCLUDED_LID, body: 'fake text' }), 'deny', 'excluded-person', 'excluded-person');
  });

  // docs/phase-2b.md, section 16: a forwarded message is someone else's words, never the owner's.
  test("a forwarded message from Carlos's number is not carlos-whatsapp (it still wakes, by the chat's mode)", () => {
    const plain = build({ ...owner, body: 'fake forwarded text' });
    assert.equal(plain.actor.trust, 'carlos-whatsapp');
    for (const isForwarded of [true, 1, 'true']) {
      const fwd = build({ ...owner, body: 'fake forwarded text', isForwarded });
      assert.equal(fwd.actor.trust, 'external', String(isForwarded));
      assert.equal(fwd.actor.id, 'person:fake-owner', 'still the same person, only not trusted');
      assert.equal(fwd.actor.excluded, false);
      assertDecision(decide(fwd, ruleset), 'allow', 'carlos', 'carlos');
    }
    assert.equal(build({ ...owner, body: 'fake text', isForwarded: false }).actor.trust, 'carlos-whatsapp');
  });

  test('forwarded keeps an excluded sender excluded, and an allowlisted one becomes external', () => {
    assertDecision(wake({ ...owner, author: EXCLUDED_LID, body: 'fake text', isForwarded: true }), 'deny', 'excluded-person', 'excluded-person');
    assert.equal(build({ ...tester, body: 'fake text', isForwarded: true }).actor.trust, 'external');
    assert.equal(build({ ...tester, body: 'fake text' }).actor.trust, 'allowlisted-person');
  });

  test('a request without the message facts is refused before any rule', () => {
    const bare = { action: 'wake', actor: { kind: 'person', trust: 'carlos-whatsapp', channel: 'whatsapp' }, target: { kind: 'chat', chat: { known: true, mode: 'carlos' } }, context: { now: NOW } };
    const d = decide(bare, ruleset);
    assert.equal(d.verdict, 'deny');
    assert.equal(d.ruleId, 'engine:invalid-request');
    assert.equal(d.reason, "invalid request: / must have required property 'message'; / must match a schema in anyOf");
  });
});

describe('gate: wakeRequest facts', () => {
  test('unknown chat: {known: false, mode: off}, kept as the target id', () => {
    const r = build({ ...base, chatId: '120363000000000009@g.us', body: 'hi' });
    assert.deepEqual(r.target, { kind: 'chat', id: '120363000000000009@g.us', chat: { known: false, mode: 'off' } });
  });

  test('known chat: id and facts from the chat document', () => {
    assert.deepEqual(build({ ...base, body: 'hi' }).target, {
      kind: 'chat',
      id: 'chat:fake-group',
      chat: { known: true, type: 'group', mode: 'address-gated', watchOnly: false, triage: 'off', replyPolicy: 'answer-addressed', noLeak: false },
    });
  });

  test('chat from msg.from, or msg.to for our own message, when chatId is missing', () => {
    assert.equal(build({ type: 'chat', body: 'hi', from: PASSALL }).target.id, 'chat:fake-passall');
    assert.equal(build({ type: 'chat', body: 'hi', fromMe: true, from: OTTIS, to: PASSALL }).target.id, 'chat:fake-passall');
  });

  test('sender: author, else from', () => {
    assert.equal(build({ ...base, body: 'hi' }).actor.waId, MEMBER);
    assert.equal(build({ ...tester, body: 'hi' }).actor.id, 'person:fake-tester');
  });

  test('type is lowercased, or unknown when missing', () => {
    assert.equal(build({ ...base, type: 'CHAT', body: 'hi' }).message.type, 'chat');
    const r = build({ ...base, type: undefined, body: 'hi' });
    assert.deepEqual([r.message.type, r.message.kind], ['unknown', 'media']);
    assert.equal(decide(r, ruleset).reason, 'non-text:unknown');
  });

  test('kind: text, captioned-image, media; media bodies are never read as text', () => {
    assert.equal(build({ ...base, type: 'text', body: 'hi' }).message.kind, 'text');
    assert.equal(build({ ...base, type: 'image', body: 'caption' }).message.kind, 'captioned-image');
    const media = build({ ...base, type: 'video', body: 'caption' }).message;
    assert.equal(media.kind, 'media');
    assert.equal(media.hasText, false);
    assert.equal('text' in media, false);
  });

  test('ageSec only with a numeric timestamp', () => {
    assert.equal(build({ ...base, body: 'hi' }).message.ageSec, 5);
    assert.equal('ageSec' in build({ ...base, timestamp: String(now), body: 'hi' }).message, false);
    assert.equal('ageSec' in build({ ...base, timestamp: undefined, body: 'hi' }).message, false);
  });

  test('a quote of a sent message sets quotesOttis; sentKeys may be an array', () => {
    const msg = { ...base, body: 'ok', quotedMessage: { id: OTTIS_MSG } };
    assert.equal(build(msg).message.quotesOttis, true);
    assert.equal(build(msg, { sentKeys: ['AAAA00000000000000000001'] }).message.quotesOttis, true);
    assert.equal(build(msg, {}).message.quotesOttis, false);
  });

  test('an @mention of an Ottis id sets mentionsOttis (not a wake reason by itself)', () => {
    const r = build({ ...base, body: 'see this', mentionedJidList: [OTTIS] });
    assert.equal(r.message.mentionsOttis, true);
    assert.equal(decide(r, ruleset).reason, 'not-addressed');
  });

  test('isFollowUp may be a boolean, but only a real one', () => {
    assert.equal(build({ ...base, body: 'hi' }, { isFollowUp: true }).message.followUp, true);
    assert.throws(() => build({ ...base, body: 'hi' }, { isFollowUp: 'true' }), /isFollowUp must be a boolean/);
    assert.throws(() => build({ ...base, body: 'hi' }, { isFollowUp: 1 }), /isFollowUp must be a boolean/);
    assert.equal(build({ ...base, body: 'hi' }, { isFollowUp: () => 'yes' }).message.followUp, false, 'a function must return true');
  });

  test('grantKinds: the active grants for this chat and sender', () => {
    assert.deepEqual(build({ ...tester, body: 'hi' }).context.grantKinds, ['impersonation-test', 'monitor']);
    assert.deepEqual(build({ ...tester, body: 'hi' }, ctx, expired).context.grantKinds, ['monitor']);
  });

  test('now must be an ISO time; the clock is never read', () => {
    assert.throws(() => wakeRequest({ msg: { ...base, body: 'hi' } }, directory), /ISO-8601/);
    assert.throws(() => wakeRequest({ msg: { ...base, body: 'hi' } }, directory, now), /ISO-8601/);
    assert.throws(() => wakeRequest({}, directory, NOW), /input\.msg/);
  });

  test("today's helpers, verbatim", () => {
    assert.equal(toSeconds(now * 1000 + 123), now);
    assert.equal(toSeconds(now), now);
    assert.equal(toSeconds(String(now)), null);
    assert.equal(messageKey(undefined), null);
    assert.equal(messageKey('not-a-serialized-id'), 'NOT-A-SERIALIZED-ID');
    assert.equal(isTrivial('  !!  '), true);
    assert.equal(isTrivial('jajaja'), true);
    assert.equal(isTrivial('👍🏽'), true);
    assert.equal(isCaptionedImage({ type: 'IMAGE', body: ' x ' }), true);
    assert.equal(isCaptionedImage({ type: 'image', body: '  ' }), false);
  });
});

describe('gate: deliver (after a wake allow)', () => {
  const deliver = (input, dir = directory) => {
    const request = deliverRequest({ chat: GROUP, sender: MEMBER, wakeReason: 'named', paused: false, ...input }, dir, NOW);
    assert.deepEqual(validateDoc('request', request), []);
    return decide(request, ruleset);
  };
  const check = (d, verdict, ruleId, reason) => assert.deepEqual([d.verdict, d.ruleId, d.reason], [verdict, ruleId, reason]);

  test('not paused, under the caps: delivered', () => check(deliver({}), 'allow', 'rule:deliver.default', 'deliver'));

  test('paused', () => check(deliver({ paused: true }), 'deny', 'rule:deliver.paused', 'paused'));

  for (const cap of ['per-chat', 'per-sender', 'global']) {
    test(`${cap} cap`, () => check(deliver({ rateLimited: cap }), 'deny', 'rule:deliver.rate-limited', `rate-limited:${cap}`));
  }

  test('a Carlos chat while paused (and over a cap) is delivered', () => {
    for (const extra of [{ paused: true }, { paused: true, rateLimited: 'global' }]) {
      check(deliver({ chat: OWNER, sender: OWNER, wakeReason: 'carlos', ...extra }), 'allow', 'rule:deliver.carlos', 'carlos');
    }
  });

  test('triage enforce: a skip drops it, unless the message was addressed', () => {
    const skip = { chat: PASSALL, sender: PASSALL, triageVerdict: 'skip' };
    check(deliver({ ...skip, wakeReason: 'pass-all' }), 'deny', 'rule:deliver.triage-skip', 'triage-skip');
    for (const wakeReason of ['named', 'reply-to-claude', 'follow-up']) assert.equal(deliver({ ...skip, wakeReason }).verdict, 'allow');
    assert.equal(deliver({ ...skip, wakeReason: 'pass-all', triageVerdict: 'wake' }).verdict, 'allow');
    assert.equal(deliver({ triageVerdict: 'skip', wakeReason: 'pass-all' }).verdict, 'allow', 'triage off in this chat');
  });

  test('paused is a safety fact: it must be given', () => {
    assert.throws(() => deliverRequest({ chat: GROUP, sender: MEMBER }, directory, NOW), /paused must be a boolean/);
    assert.throws(() => deliverRequest({ chat: GROUP, paused: 'false' }, directory, NOW), /paused must be a boolean/);
    assert.throws(() => deliverRequest({ chat: GROUP, paused: false, rateLimited: 'hourly' }, directory, NOW), /rateLimited/);
  });
});

describe('gate: fixtures', () => {
  test('fixture documents are schema-valid', () => {
    for (const [entity, list] of [['chat', docs.chats], ['person', docs.persons], ['session', docs.sessions], ['grant', docs.grants], ['rule', [...seeded.values()]]]) {
      for (const doc of list) assert.deepEqual(validateDoc(entity, doc), [], doc._id);
    }
    assert.deepEqual(validateDoc('settings', docs.settings), []);
  });
});
