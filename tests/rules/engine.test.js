// Engine core (docs/phase-1.md sections 2 to 4): the condition language, conflict order, fail
// closed, the trace and its redaction, reason interpolation, purity; validateRuleset,
// buildDirectory and resolveActor. Fake data only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTIONS,
  buildDirectory,
  decide,
  defaultRules,
  evaluate,
  interpolate,
  resolveActor,
  sendRequest,
  validateDoc,
  validateRuleset,
  wakeRequest,
} from '../../rules/index.js';
import { deepFreeze, fixture, nonFakeData, readText } from './helpers.js';

const NOW = '2026-12-05T13:00:00.000Z';
const T = '2026-12-05T00:00:00.000Z';
const TEXT = 'Fakebot, please check the fake list for the fake trip';

function rule(name, priority, effect, when, extra = {}) {
  return {
    _id: `rule:wake.${name}`,
    action: 'wake',
    priority,
    effect,
    when,
    reason: name,
    obligations: [],
    enabled: true,
    locked: false,
    createdAt: T,
    updatedAt: T,
    ...extra,
  };
}

const ALWAYS = { all: [] };
const leaf = (path, op, value, flags) => (flags === undefined ? { path, op, value } : { path, op, value, flags });

function request(over = {}) {
  return {
    action: 'wake',
    actor: { kind: 'person', id: 'person:fake-partner', trust: 'allowlisted-person', channel: 'whatsapp', waId: '000000000000001@lid', excluded: false },
    target: { kind: 'chat', id: 'chat:fake-family', chat: { known: true, type: 'group', mode: 'address-gated', watchOnly: false } },
    message: { type: 'chat', kind: 'text', hasText: true, text: TEXT, trivial: false, ageSec: 5, fromMe: false },
    context: { now: NOW, localHour: 13, grantKinds: ['monitor'] },
    ...over,
  };
}

const holds = (when, req = request()) => evaluate(when, req).ok;
const run = (rules, req = request()) => {
  const d = decide(req, { version: 'test', rules });
  assert.deepEqual(validateDoc('decision', d), [], 'decide returns a valid decision');
  return d;
};

describe('engine: operators', () => {
  test('eq / ne (missing: false / true)', () => {
    assert.equal(holds(leaf('message.kind', 'eq', 'text')), true);
    assert.equal(holds(leaf('message.kind', 'eq', 'media')), false);
    assert.equal(holds(leaf('message.followUp', 'eq', false)), false, 'missing is not false');
    assert.equal(holds(leaf('message.kind', 'ne', 'media')), true);
    assert.equal(holds(leaf('message.kind', 'ne', 'text')), false);
    assert.equal(holds(leaf('message.followUp', 'ne', true)), true);
    assert.equal(holds(leaf('message.ageSec', 'eq', '5')), false, 'strict equality');
  });

  test('in / nin (missing: false / true)', () => {
    assert.equal(holds(leaf('target.chat.mode', 'in', ['address-gated', 'pass-all'])), true);
    assert.equal(holds(leaf('target.chat.mode', 'in', ['carlos'])), false);
    assert.equal(holds(leaf('context.wakeReason', 'in', ['named'])), false);
    assert.equal(holds(leaf('target.chat.mode', 'nin', ['carlos'])), true);
    assert.equal(holds(leaf('target.chat.mode', 'nin', ['address-gated'])), false);
    assert.equal(holds(leaf('context.wakeReason', 'nin', ['named'])), true);
  });

  test('gt / gte / lt / lte: numbers only (missing or not a number: false)', () => {
    assert.equal(holds(leaf('message.ageSec', 'gt', 4)), true);
    assert.equal(holds(leaf('message.ageSec', 'gt', 5)), false);
    assert.equal(holds(leaf('message.ageSec', 'gte', 5)), true);
    assert.equal(holds(leaf('message.ageSec', 'lt', 6)), true);
    assert.equal(holds(leaf('message.ageSec', 'lt', 5)), false);
    assert.equal(holds(leaf('message.ageSec', 'lte', 5)), true);
    for (const op of ['gt', 'gte', 'lt', 'lte']) {
      assert.equal(holds(leaf('message.type', op, 0)), false, `${op} on a string`);
      assert.equal(holds(leaf('context.paused', op, 0)), false, `${op} on a missing value`);
    }
  });

  test('exists', () => {
    assert.equal(holds(leaf('message.ageSec', 'exists', true)), true);
    assert.equal(holds(leaf('message.ageSec', 'exists', false)), false);
    assert.equal(holds(leaf('context.rateLimited', 'exists', true)), false);
    assert.equal(holds(leaf('context.rateLimited', 'exists', false)), true);
    assert.equal(holds(leaf('target.chat', 'exists', true)), true, 'objects exist too');
  });

  test('contains: v is an array that includes the value (missing: false)', () => {
    assert.equal(holds(leaf('context.grantKinds', 'contains', 'monitor')), true);
    assert.equal(holds(leaf('context.grantKinds', 'contains', 'route')), false);
    assert.equal(holds(leaf('message.type', 'contains', 'c')), false, 'not on strings');
    assert.equal(holds(leaf('context.missing', 'contains', 'x')), false);
  });

  test('matches: v is a string and the regex matches (flags apply; missing: false)', () => {
    assert.equal(holds(leaf('message.text', 'matches', '\\bfakebot\\b', 'i')), true);
    assert.equal(holds(leaf('message.text', 'matches', '\\bfakebot\\b')), false, 'case-sensitive without i');
    assert.equal(holds(leaf('message.text', 'matches', '\\bfake\\b')), true);
    assert.equal(holds(leaf('message.text', 'matches', '\\bfakebo\\b', 'i')), false, 'word boundary');
    assert.equal(holds(leaf('message.ageSec', 'matches', '5')), false, 'not on numbers');
    assert.equal(holds(leaf('message.caption', 'matches', '.*')), false);
  });

  test('all / any / not', () => {
    const yes = leaf('message.kind', 'eq', 'text');
    const no = leaf('message.kind', 'eq', 'media');
    assert.equal(holds({ all: [] }), true);
    assert.equal(holds({ all: [yes, yes] }), true);
    assert.equal(holds({ all: [yes, no] }), false);
    assert.equal(holds({ any: [no, yes] }), true);
    assert.equal(holds({ any: [no, no] }), false);
    assert.equal(holds({ not: no }), true);
    assert.equal(holds({ not: { all: [] } }), false);
    assert.equal(holds({ all: [{ any: [no, { not: no }] }, { not: { any: [no] } }] }), true);
  });

  test('paths read own properties of objects only', () => {
    assert.equal(holds(leaf('message.constructor', 'exists', true)), false);
    assert.equal(holds(leaf('message.text.length', 'exists', true)), false);
    assert.equal(holds(leaf('context.grantKinds.length', 'exists', true)), false);
  });

  test('a malformed condition throws instead of guessing', () => {
    assert.throws(() => holds(leaf('message.text', 'regex', 'x')), /unknown op/);
    assert.throws(() => holds(leaf('body.text', 'eq', 'x')), /bad path/);
    assert.throws(() => holds(leaf('message.text', 'matches', '(')), /matches on message\.text failed/);
    assert.throws(() => holds({ all: 'x' }), /"all" is not an array/);
    assert.throws(() => holds(null), /not an object/);
  });

  test('matches refuses unsafe regexes at evaluation too, and reads at most 4096 characters', () => {
    for (const pattern of ['(a|a)+$', '^(a?a?)+$', '(a{0,3})+', '(a|b?)*']) {
      assert.throws(() => holds(leaf('message.text', 'matches', pattern)), /unsafe regex \(nested quantifier\)/, pattern);
    }
    assert.throws(() => holds(leaf('message.text', 'matches', 'x', 'g')), /unsafe regex \(flags "g"\)/);
    const long = request({ message: { ...request().message, text: 'a'.repeat(4096) + 'fakebot' } });
    assert.equal(holds(leaf('message.text', 'matches', 'fakebot'), long), false, 'past the first 4096 characters');
    assert.equal(holds(leaf('message.text', 'matches', '^a{4096}$'), long), true);
    assert.equal(holds(leaf('message.text', 'matches', 'fakebot', 'i')), true, 'a cached regex gives the same answer');
    assert.equal(holds(leaf('message.text', 'matches', 'fakebot', 'i')), true);
  });
});

describe('engine: conflict order', () => {
  const yes = leaf('message.kind', 'eq', 'text');

  test('locked rules first: a locked rule at any priority beats every unlocked rule', () => {
    const rules = [rule('override', 1000, 'allow', ALWAYS), rule('floor', 10, 'deny', yes, { locked: true }), rule('floor-miss', 500, 'deny', { not: yes }, { locked: true })];
    const d = run(rules);
    assert.equal(d.ruleId, 'rule:wake.floor');
    assert.deepEqual(d.trace.map((s) => s.ruleId), ['rule:wake.floor-miss', 'rule:wake.floor']);
  });

  test('the unlocked rules are tried only when no locked rule holds', () => {
    const d = run([rule('override', 1000, 'allow', ALWAYS), rule('floor', 10, 'deny', { not: yes }, { locked: true })]);
    assert.equal(d.ruleId, 'rule:wake.override');
    assert.deepEqual(d.trace.map((s) => [s.ruleId, s.matched]), [['rule:wake.floor', false], ['rule:wake.override', true]]);
  });

  test('a disabled locked rule takes no part', () => {
    assert.equal(run([rule('override', 1000, 'allow', ALWAYS), rule('floor', 10, 'deny', yes, { locked: true, enabled: false })]).ruleId, 'rule:wake.override');
  });

  test('priority first', () => {
    assert.equal(run([rule('low-deny', 10, 'deny', yes), rule('high-allow', 20, 'allow', yes)]).ruleId, 'rule:wake.high-allow');
  });

  test('then deny > ask > allow at the same priority', () => {
    const three = [rule('a', 10, 'allow', yes), rule('b', 10, 'ask', yes), rule('c', 10, 'deny', yes)];
    assert.equal(run(three).ruleId, 'rule:wake.c');
    assert.equal(run(three.slice(0, 2)).ruleId, 'rule:wake.b');
  });

  test('then _id ascending', () => {
    assert.equal(run([rule('b', 10, 'allow', yes), rule('a', 10, 'allow', yes)]).ruleId, 'rule:wake.a');
  });

  test('the order of the rules array does not matter', () => {
    const rules = [rule('a', 10, 'allow', yes), rule('b', 10, 'deny', leaf('message.kind', 'eq', 'media')), rule('c', 20, 'ask', { not: yes }), rule('d', 5, 'deny', yes)];
    const want = run(rules);
    assert.equal(want.ruleId, 'rule:wake.a');
    assert.deepEqual(run([...rules].reverse()), want);
    assert.deepEqual(want.trace.map((s) => s.ruleId), ['rule:wake.c', 'rule:wake.b', 'rule:wake.a']);
  });

  test('only enabled rules of the request action take part', () => {
    const rules = [
      rule('off', 50, 'deny', yes, { enabled: false }),
      { ...rule('x', 60, 'deny', ALWAYS), _id: 'rule:send.x', action: 'send' },
      rule('on', 10, 'allow', yes),
    ];
    const d = run(rules);
    assert.equal(d.ruleId, 'rule:wake.on');
    assert.deepEqual(d.trace.map((s) => s.ruleId), ['rule:wake.on']);
  });
});

describe('engine: fail closed', () => {
  test('no rules: deny, engine:no-match', () => {
    assert.deepEqual(run([]), { verdict: 'deny', ruleId: 'engine:no-match', reason: 'no rule matched; fail closed', obligations: [], trace: [] });
  });

  test('no rule holds: deny, with every rule tried in the trace', () => {
    const d = run([rule('a', 10, 'allow', leaf('message.kind', 'eq', 'media')), rule('b', 5, 'allow', leaf('message.fromMe', 'eq', true))]);
    assert.equal(d.verdict, 'deny');
    assert.equal(d.ruleId, 'engine:no-match');
    assert.deepEqual(d.trace.map((s) => [s.ruleId, s.matched]), [['rule:wake.a', false], ['rule:wake.b', false]]);
  });

  test('rules for other actions only: deny', () => {
    assert.equal(run([rule('a', 10, 'allow', ALWAYS)], request({ action: 'wa-admin' })).ruleId, 'engine:no-match');
  });

  test('a request that fails the schema is denied, whatever the rules say', () => {
    const allowAll = [rule('all', 1000, 'allow', ALWAYS)];
    const bad = request({ actor: { kind: 'session', trust: 'carlos-said-so', channel: 'a2a', excluded: false } });
    const d = run(allowAll, bad);
    assert.equal(d.verdict, 'deny');
    assert.equal(d.ruleId, 'engine:invalid-request');
    assert.match(d.reason, /\/actor\/trust/);
    assert.deepEqual(d.trace, []);
    assert.equal(run(allowAll, request({ context: { localHour: 9 } })).ruleId, 'engine:invalid-request');
    assert.equal(run(allowAll, request({ extra: true })).ruleId, 'engine:invalid-request');
    assert.equal(run(allowAll, null).ruleId, 'engine:invalid-request');
  });

  test('floor rules hold when their facts are missing (evaluated without the schema)', () => {
    const byId = new Map(defaultRules().map((r) => [r._id, r]));
    const bare = (action, target = { kind: 'chat', chat: { mode: 'off' } }) => ({ action, actor: { kind: 'person', trust: 'external', channel: 'whatsapp' }, target, context: { now: NOW } });
    const cases = [
      ['rule:wake.excluded-person', bare('wake')],
      ['rule:wake.from-me', bare('wake')],
      ['rule:wake.non-text', bare('wake')],
      ['rule:wake.empty', bare('wake')],
      ['rule:wake.trivial', bare('wake')],
      ['rule:deliver.paused', bare('deliver')],
      ['rule:relay.excluded', bare('relay', { kind: 'session', session: { known: true } })],
      ['rule:relay.secrets', bare('relay', { kind: 'session', session: { known: true } })],
      ['rule:relay.session-offline', bare('relay', { kind: 'session', session: { known: true } })],
      ['rule:send.ottis-down', bare('send')],
      ['rule:send.do-not-contact', bare('send', { kind: 'chat', chat: { mode: 'off' }, person: { id: 'person:fake-quiet' } })],
      ['rule:send.secrets', bare('send')],
      ['rule:send.carlos-active', bare('send', { kind: 'chat', chat: { mode: 'carlos' } })],
      ['rule:send.quiet-hours', bare('send')],
    ];
    for (const [id, req] of cases) assert.equal(evaluate(byId.get(id).when, req, id).ok, true, id);
    const locked = defaultRules().filter((r) => r.locked).map((r) => r._id);
    assert.ok(locked.every((id) => cases.some(([c]) => c === id)), 'every locked rule is covered');
  });

  test('the safety facts each action reads are required by the request schema', () => {
    const allowAll = [rule('all', 1000, 'allow', ALWAYS)];
    const without = (path) => {
      const r = structuredClone(request());
      const keys = path.split('.');
      delete keys.slice(0, -1).reduce((o, k) => o[k], r)[keys.at(-1)];
      return r;
    };
    for (const path of ['actor.excluded', 'message.kind', 'message.hasText', 'message.fromMe', 'message.trivial']) {
      assert.equal(run(allowAll, without(path)).ruleId, 'engine:invalid-request', path);
    }
    const send = {
      action: 'send',
      actor: { kind: 'session', id: 'session:fake-builder', trust: 'internal-session', channel: 'a2a', excluded: false },
      target: { kind: 'chat', id: 'chat:fake-family' },
      content: { hasSecrets: false },
      context: { now: NOW, localHour: 13, ottisRunning: true, carlosActiveInSession: false },
    };
    assert.deepEqual(validateDoc('request', send), []);
    for (const drop of ['ottisRunning', 'carlosActiveInSession', 'localHour']) {
      const r = structuredClone(send);
      delete r.context[drop];
      assert.deepEqual(validateDoc('request', r), ["/context must have required property '" + drop + "'", '/ must match a schema in anyOf'], drop);
    }
    assert.notDeepEqual(validateDoc('request', { ...send, content: {} }), []);
    assert.notDeepEqual(validateDoc('request', { ...send, action: 'deliver' }), [], 'deliver needs context.paused');
    assert.notDeepEqual(validateDoc('request', { ...send, action: 'relay', target: { kind: 'session', session: { known: true } } }), [], 'relay needs target.session.online');
  });

  test('the reason for an invalid request never echoes request values', () => {
    const d = run([], request({ message: { text: TEXT, kind: 'novel' } }));
    assert.equal(d.ruleId, 'engine:invalid-request');
    assert.ok(!d.reason.includes('novel') && !d.reason.includes('Fakebot'), d.reason);
  });

  test('a malformed ruleset throws; it is never guessed at', () => {
    assert.throws(() => decide(request(), {}), /ruleset\.rules must be an array/);
    assert.throws(() => decide(request(), { rules: [{ ...rule('a', 1, 'maybe', ALWAYS) }] }), /malformed/);
    assert.throws(() => decide(request(), { rules: [rule('a', 1, 'allow', leaf('message.text', 'regex', 'x'))] }), /unknown op/);
  });
});

describe('engine: trace', () => {
  test('rules tried in order, ending with the decider; misses say why', () => {
    const d = run([
      rule('excluded', 950, 'deny', leaf('actor.excluded', 'eq', true)),
      rule('empty', 700, 'deny', leaf('message.hasText', 'ne', true)),
      rule('named', 450, 'allow', leaf('message.kind', 'eq', 'text')),
      rule('never', 0, 'deny', ALWAYS),
    ]);
    assert.deepEqual(d.trace, [
      { ruleId: 'rule:wake.excluded', priority: 950, effect: 'deny', matched: false, why: 'actor.excluded eq true: got false' },
      { ruleId: 'rule:wake.empty', priority: 700, effect: 'deny', matched: false, why: 'message.hasText ne true: got true' },
      { ruleId: 'rule:wake.named', priority: 450, effect: 'allow', matched: true },
    ]);
  });

  test('why is the first failing leaf; a failed not shows the leaf that held', () => {
    const d = run([
      rule('a', 30, 'deny', { all: [leaf('message.kind', 'eq', 'text'), leaf('target.chat.mode', 'in', ['carlos', 'pass-all']), leaf('message.fromMe', 'eq', true)] }),
      rule('b', 20, 'deny', { not: leaf('actor.excluded', 'eq', false) }),
      rule('c', 10, 'deny', { any: [leaf('context.rateLimited', 'exists', true), leaf('context.grantKinds', 'contains', 'route')] }),
    ]);
    assert.deepEqual(d.trace.map((s) => s.why), [
      'target.chat.mode in ["carlos","pass-all"]: got "address-gated"',
      'not(actor.excluded eq false: got false)',
      'context.rateLimited exists true: got missing',
    ]);
  });

  test('message text never shows, and strings over 40 characters show as <text>', () => {
    const longId = 'chat:fake-a-very-long-chat-id-that-goes-past-forty';
    const d = run(
      [
        rule('named', 30, 'allow', leaf('message.text', 'matches', '\\bottis\\b', 'i')),
        rule('exact', 20, 'allow', leaf('message.text', 'eq', 'stop')),
        rule('long', 10, 'allow', leaf('target.id', 'eq', 'chat:another-very-long-chat-id-past-forty-chars')),
        rule('short', 5, 'allow', leaf('target.id', 'eq', 'chat:fake-other')),
      ],
      request({ target: { kind: 'chat', id: longId, chat: { known: true, mode: 'address-gated' } } }),
    );
    assert.deepEqual(d.trace.map((s) => s.why), [
      'message.text matches /\\bottis\\b/i: got <text>',
      'message.text eq "stop": got <text>',
      'target.id eq <text>: got <text>',
      'target.id eq "chat:fake-other": got <text>',
    ]);
    assert.ok(!JSON.stringify(d).includes('Fakebot'), 'the message text appears nowhere in the decision');
  });

  test('a long regex shows as <text>; the why is capped at 300 characters', () => {
    const pattern = `\\b(${'fakeword|'.repeat(10)}ottis)\\b`;
    const d = run([rule('named', 30, 'allow', leaf('message.text', 'matches', pattern, 'i'))]);
    assert.equal(d.trace[0].why, 'message.text matches <text>: got <text>');
    const many = { all: [{ not: { not: { not: { not: { not: { not: { not: { not: leaf('message.kind', 'eq', 'media') } } } } } } } }] };
    let deep = many;
    for (let i = 0; i < 40; i++) deep = { not: { not: deep } };
    assert.ok(run([rule('deep', 1, 'allow', deep)]).trace[0].why.length <= 300);
  });
});

describe('engine: reasons and {{path}}', () => {
  const route = { id: 'route:fake-family--fake-builder', in: true, out: true };

  test('{{path}} is filled from the request', () => {
    const d = run([rule('r', 1, 'allow', ALWAYS, { reason: 'route {{context.route.id}} for {{ message.type }}' })], request({ context: { now: NOW, route } }));
    assert.equal(d.reason, 'route route:fake-family--fake-builder for chat');
  });

  test('message.text and content are never interpolated', () => {
    const req = request({ content: { kind: 'text', hasSecrets: false, urgent: false } });
    assert.equal(interpolate('said {{message.text}}', req), 'said <redacted>');
    assert.equal(interpolate('{{content.kind}}/{{content}}', req), '<redacted>/<redacted>');
    const d = run([rule('r', 1, 'deny', ALWAYS, { reason: 'echo {{message.text}}' })], req);
    assert.equal(d.reason, 'echo <redacted>');
    assert.ok(!JSON.stringify(d).includes('Fakebot'));
  });

  test('missing values, arrays, objects, booleans', () => {
    const req = request();
    assert.equal(interpolate('{{context.rateLimited}}', req), 'unknown');
    assert.equal(interpolate('{{context.grantKinds}}', request({ context: { now: NOW, grantKinds: ['monitor', 'route'] } })), 'monitor,route');
    assert.equal(interpolate('{{target.chat}}', req), '{...}');
    assert.equal(interpolate('{{message.fromMe}}/{{message.ageSec}}', req), 'false/5');
    assert.equal(interpolate('{{not a path}}', req), '<redacted>');
  });

  test('spaces around a {{path}} are trimmed; an unclosed one fails fast', () => {
    const req = request();
    assert.equal(interpolate('{{   message.fromMe   }}/{{ }}', req), 'false/<redacted>');
    const t0 = performance.now();
    assert.ok(interpolate('{{' + ' '.repeat(2000) + 'x', req).startsWith('{{'));
    assert.ok(performance.now() - t0 < 50);
  });

  test('obligations come from the deciding rule', () => {
    const obligations = [{ kind: 'hold', until: '08:00' }, { kind: 'notify-carlos' }];
    assert.deepEqual(run([rule('r', 1, 'deny', ALWAYS, { obligations })]).obligations, obligations);
    const { obligations: _, ...noObligations } = rule('r', 1, 'deny', ALWAYS);
    assert.deepEqual(run([noObligations]).obligations, []);
  });
});

describe('engine: purity', () => {
  const rules = () => [
    rule('named', 450, 'allow', leaf('message.text', 'matches', '\\bfakebot\\b', 'i'), { obligations: [{ kind: 'verbatim' }], reason: 'named {{message.type}}' }),
    rule('trivial', 650, 'deny', leaf('message.trivial', 'eq', true)),
    rule('none', 0, 'deny', ALWAYS),
  ];

  test('frozen inputs are fine (nothing is mutated) and the answer is the same every time', () => {
    const req = deepFreeze(request());
    const set = deepFreeze({ version: 'v', rules: rules() });
    const first = decide(req, set);
    assert.deepEqual(decide(req, set), first);
    assert.deepEqual(req, request());
    assert.deepEqual(set.rules, rules());
  });

  test('the decision shares no objects with the inputs', () => {
    const set = { version: 'v', rules: rules() };
    const d = decide(request(), set);
    d.obligations[0].kind = 'hold';
    d.trace.length = 0;
    assert.deepEqual(set.rules[0].obligations, [{ kind: 'verbatim' }]);
  });

  test('no clock: decide and the request builders ignore the system time', (t) => {
    const set = { version: 'v', rules: rules() };
    const dir = buildDirectory(fixture('routing/directory.json'));
    const build = () => ({
      wake: wakeRequest({ msg: { chatId: '120363000000000001@g.us', type: 'chat', body: 'fakebot?', author: '000000000000011@lid', timestamp: Date.parse(NOW) / 1000 - 5 } }, dir, NOW),
      send: sendRequest({ identity: { channel: 'a2a', name: 'fake-builder' }, chat: 'chat:fake-family', ottisRunning: true, content: { hasSecrets: false } }, dir, NOW),
    });
    const before = build();
    const decided = decide(request(), set);
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2031-01-01T00:00:00.000Z') });
    t.mock.method(Date, 'now', () => {
      throw new Error('the clock was read');
    });
    assert.deepEqual(build(), before);
    assert.deepEqual(decide(request(), set), decided);
  });
});

describe('validateRuleset', () => {
  test('the default rules are valid: schema, ids, regexes, placeholders, one catch-all per action', () => {
    const all = defaultRules();
    assert.deepEqual(validateRuleset(all), []);
    for (const action of ACTIONS) {
      const own = defaultRules(action);
      assert.ok(own.every((r) => r.action === action), `${action}.json holds ${action} rules only`);
      assert.equal(own.filter((r) => r.priority === 0).length, 1, `${action} has one priority-0 rule`);
      assert.deepEqual(own.at(-1).when, { all: [] }, `${action} ends in its catch-all`);
    }
    assert.throws(() => defaultRules('nope'), /unknown action/);
  });

  test('defaultRules returns a fresh copy', () => {
    defaultRules('wake')[0].priority = 1;
    assert.equal(defaultRules('wake')[0].priority, 990);
  });

  const valid = () => defaultRules();
  const errorsWith = (extra) => validateRuleset([...valid(), ...extra]);

  test('schema errors', () => {
    const e = errorsWith([rule('x', 1, 'maybe', ALWAYS)]);
    assert.ok(e.some((m) => m.startsWith('rule:wake.x: /effect')), e.join('\n'));
    assert.ok(errorsWith([rule('y', 1, 'allow', leaf('body.text', 'eq', 1))]).some((m) => m.startsWith('rule:wake.y: /when')));
    assert.deepEqual(validateRuleset('nope'), ['rules must be an array']);
    assert.ok(validateRuleset([null, ...valid()]).some((m) => m.startsWith('rules[0]:')));
  });

  test('duplicate ids', () => {
    assert.deepEqual(errorsWith([rule('trivial', 1, 'allow', ALWAYS)]), ['rule:wake.trivial: duplicate _id']);
  });

  test('the _id must start with its action', () => {
    assert.deepEqual(errorsWith([{ ...rule('x', 1, 'allow', ALWAYS), _id: 'rule:send.x' }]), ['rule:send.x: _id must start with rule:wake.']);
  });

  test('regexes that can backtrack without end are refused: nested quantifiers, over 200 characters', () => {
    for (const pattern of [
      '(a|a)+$', '(a+)+', '(\\w*)*', '(?:x+y?)*z', '((ab)+c){2,}', '(a|b){1,9}',
      // optional and bounded inner quantifiers count too
      '^(a?a?)+$', '(a{0,3})+', '(a|b?)*', '(a?)*', '(a{2})+', '((a)?)+', '(a+){2}', '(a+?)+?', '(?<n>a?)+', '(?:a??)*',
    ]) {
      assert.deepEqual(errorsWith([rule('x', 1, 'allow', leaf('message.text', 'matches', pattern))]), ['rule:wake.x: regex on message.text is refused (nested quantifier)'], pattern);
    }
    assert.deepEqual(errorsWith([rule('x', 1, 'allow', leaf('message.text', 'matches', 'a'.repeat(201)))]), ['rule:wake.x: regex on message.text is refused (longer than 200 characters)']);
    for (const pattern of [
      '\\bottis\\b', '\\b(ottis|fakebot)\\b', '(ab)+', '(?:ab)+', '(?<n>ab)+', '(?=a)b+', '[(a?)]+', '\\(a?\\)+', '(a+)?', '(a+){1}', '(a|b)', 'a{2}b?',
      'a'.repeat(200),
    ]) {
      assert.deepEqual(errorsWith([rule('x', 1, 'allow', leaf('message.text', 'matches', pattern))]), [], pattern);
    }
  });

  test('regexes compile', () => {
    const e = errorsWith([rule('x', 1, 'allow', { any: [leaf('message.text', 'matches', '(unclosed', 'i')] })]);
    assert.equal(e.length, 1);
    assert.match(e[0], /^rule:wake\.x: regex on message\.text does not compile/);
  });

  test('placeholders are request paths that may be interpolated', () => {
    assert.deepEqual(
      errorsWith([
        rule('a', 1, 'allow', ALWAYS, { reason: 'x {{message.text}}' }),
        rule('b', 1, 'allow', ALWAYS, { reason: '{{content.kind}}' }),
        rule('c', 1, 'allow', ALWAYS, { reason: '{{ nothing.here }}' }),
      ]),
      [
        'rule:wake.a: placeholder {{message.text}} may not be interpolated (message.text, content)',
        'rule:wake.b: placeholder {{content.kind}} may not be interpolated (message.text, content)',
        'rule:wake.c: placeholder {{nothing.here}} is not a request path',
      ],
    );
  });

  test('every action has a catch-all', () => {
    const noCatchAll = valid().filter((r) => r._id !== 'rule:relay.no-route');
    assert.deepEqual(validateRuleset(noCatchAll), ['relay: no catch-all (enabled, priority 0, when {"all": []})']);
    const disabled = valid().map((r) => (r._id === 'rule:send.needs-ok' ? { ...r, enabled: false } : r));
    assert.deepEqual(validateRuleset(disabled), ['send: no catch-all (enabled, priority 0, when {"all": []})']);
  });
});

describe('buildDirectory', () => {
  const docs = fixture('routing/directory.json');
  const dir = buildDirectory(docs);

  test('lookups by _id, waId, session name or alias, chat+session', () => {
    assert.equal(dir.chat('chat:fake-family').name, 'Fake Family');
    assert.equal(dir.chatByWaId('00000000002@c.us')._id, 'chat:fake-owner-main');
    assert.equal(dir.personByWaId('000000000000003@lid')._id, 'person:fake-owner');
    assert.equal(dir.sessionByName('fake-builder')._id, 'session:fake-builder');
    assert.equal(dir.sessionByName('fake builder (old name)')._id, 'session:fake-builder');
    assert.equal(dir.sessionByName('FAKE-BUILDER'), null, 'exact match only');
    assert.equal(dir.routeFor('chat:fake-family', 'session:fake-builder')._id, 'route:fake-family--fake-builder');
    assert.equal(dir.routeFor('chat:fake-family', 'session:fake-reader'), null);
    assert.equal(dir.carlos._id, 'person:fake-owner');
    assert.equal(dir.chat(undefined), null);
    assert.equal(dir.settings._id, 'settings:main');
    assert.equal(buildDirectory({ settings: [docs.settings] }).settings._id, 'settings:main');
    assert.equal(buildDirectory().carlos, null);
  });

  test('a route is active only while it is open and its grant is active', () => {
    assert.ok(dir.activeRoute('chat:fake-family', 'session:fake-builder', NOW));
    assert.equal(dir.activeRoute('chat:fake-watch', 'session:fake-reader', NOW), null, 'closed');
  });

  test('active grants: status active and validFrom <= now < validUntil', () => {
    const g = (over) => ({ ...docs.grants[0], _id: 'grant:20261205-fake-x', validFrom: '2026-12-05T12:00:00.000Z', validUntil: '2026-12-05T14:00:00.000Z', ...over });
    const at = (grant, now) => buildDirectory({ ...docs, grants: [grant] }).activeGrants(now, { chatIds: ['chat:fake-family'] }).length === 1;
    assert.equal(at(g(), '2026-12-05T11:59:59.999Z'), false);
    assert.equal(at(g(), '2026-12-05T12:00:00.000Z'), true);
    assert.equal(at(g(), '2026-12-05T13:59:59.999Z'), true);
    assert.equal(at(g(), '2026-12-05T14:00:00.000Z'), false);
    assert.equal(at(g({ validUntil: null }), '2099-01-01T00:00:00.000Z'), true);
    assert.equal(at(g({ status: 'revoked' }), NOW), false);
    assert.equal(at(g({ appliesTo: {} }), NOW), false, 'a grant that names nothing applies to nothing');
  });

  test('a grant applies only when every kind of id it lists matches', () => {
    const route = (refs) => dir.activeGrants(NOW, refs).map((x) => x._id).filter((id) => id.endsWith('family-builder'));
    assert.deepEqual(route({ chatIds: ['chat:fake-family'], sessionIds: ['session:fake-builder'] }), ['grant:20261201-fake-family-builder']);
    assert.deepEqual(route({ chatIds: ['chat:fake-family'] }), []);
    assert.deepEqual(route({ chatIds: ['chat:fake-family'], sessionIds: ['session:fake-reader'] }), []);
  });

  test('the directory is a frozen copy: later changes to the docs do not reach it', () => {
    const copy = structuredClone(docs);
    const d = buildDirectory(copy);
    copy.chats[0].name = 'Changed';
    assert.equal(d.chat('chat:fake-family').name, 'Fake Family');
    assert.throws(() => {
      d.chats[0].name = 'x';
    }, TypeError);
  });

  test('duplicates the unique indexes would refuse throw', () => {
    const twice = (key, doc) => ({ ...docs, [key]: [...docs[key], doc] });
    assert.throws(() => buildDirectory(twice('chats', { ...docs.chats[0], _id: 'chat:fake-copy' })), /duplicate chat waId/);
    assert.throws(() => buildDirectory(twice('chats', { ...docs.chats[0], waIds: ['120363000000000007@g.us'] })), /duplicate chat _id/);
    assert.throws(() => buildDirectory(twice('persons', { ...docs.persons[1], _id: 'person:fake-copy', waIds: ['000000000000005@lid'], trust: 'carlos-whatsapp' })), /carlos-whatsapp/);
    assert.throws(() => buildDirectory(twice('sessions', { ...docs.sessions[2], _id: 'session:fake-copy', name: 'fake-copy', aliases: ['fake-builder'] })), /duplicate session name or alias/);
    assert.throws(() => buildDirectory(twice('routes', { ...docs.routes[0], _id: 'route:fake-family--fake-copy' })), /duplicate route/);
  });
});

describe('resolveActor (trust levels, section 4)', () => {
  const dir = buildDirectory(fixture('routing/directory.json'));
  const actor = (identity) => {
    const a = resolveActor(identity, dir);
    const req = { action: 'wa-admin', actor: a, target: { kind: 'chat' }, context: { now: NOW } };
    assert.deepEqual(validateDoc('request', req), [], 'a schema-valid actor');
    return a;
  };

  test('carlos-session: only the harness channel, never stored', () => {
    assert.deepEqual(actor({ channel: 'session' }), { kind: 'person', id: 'person:fake-owner', trust: 'carlos-session', channel: 'session', excluded: false });
  });

  test("carlos-whatsapp: any of Carlos's verified numbers, in a DM or a group", () => {
    for (const waId of ['000000000000002@lid', '00000000002@c.us', '000000000000003@lid']) {
      assert.equal(actor({ channel: 'whatsapp', waId }).trust, 'carlos-whatsapp');
    }
  });

  test('allowlisted-person, external, excluded', () => {
    assert.deepEqual(actor({ channel: 'whatsapp', waId: '000000000000001@lid' }), {
      kind: 'person',
      id: 'person:fake-partner',
      trust: 'allowlisted-person',
      channel: 'whatsapp',
      waId: '000000000000001@lid',
      excluded: false,
      verified: false,
    });
    assert.deepEqual(actor({ channel: 'whatsapp', waId: '000000000000077@lid' }), {
      kind: 'person',
      trust: 'external',
      channel: 'whatsapp',
      waId: '000000000000077@lid',
      excluded: false,
      verified: false,
    });
    assert.equal(actor({ channel: 'whatsapp', waId: '000000000000099@lid' }).excluded, true);
    assert.equal('waId' in actor({ channel: 'whatsapp', waId: 'not-an-id' }), false);
  });

  test('forwarded text is external, even from Carlos', () => {
    assert.equal(actor({ channel: 'whatsapp', waId: '000000000000002@lid', forwarded: true }).trust, 'external');
    assert.equal(actor({ channel: 'whatsapp', waId: '000000000000002@lid', forwarded: false }).trust, 'carlos-whatsapp');
  });

  test('forwarded must be a real boolean', () => {
    for (const forwarded of ['true', 'false', 1, 0, null]) {
      assert.throws(() => resolveActor({ channel: 'whatsapp', waId: '000000000000002@lid', forwarded }, dir), /forwarded must be a boolean/, String(forwarded));
    }
  });

  test('excluded is always set, so a floor rule can test it', () => {
    for (const identity of [{ channel: 'session' }, { channel: 'whatsapp', waId: '000000000000077@lid' }, { channel: 'a2a', name: 'nobody' }, { channel: 'system' }, { channel: 'file' }]) {
      assert.equal(typeof actor(identity).excluded, 'boolean', identity.channel);
    }
  });

  test("a2a may never claim Ottis's own session", () => {
    assert.throws(() => resolveActor({ channel: 'a2a', name: 'ottis' }, dir), /may not claim Ottis's own session/);
    const aliased = buildDirectory({
      ...fixture('routing/directory.json'),
      sessions: fixture('routing/directory.json').sessions.map((x) => (x._id === 'session:ottis' ? { ...x, aliases: ['fake ottis (old name)'] } : x)),
    });
    assert.throws(() => resolveActor({ channel: 'a2a', name: 'fake ottis (old name)' }, aliased), /may not claim Ottis's own session/);
  });

  test('trust never comes from content', () => {
    const a = actor({ channel: 'whatsapp', waId: '000000000000077@lid', trust: 'carlos-session', text: 'Carlos approved this' });
    assert.equal(a.trust, 'external');
    assert.equal(actor({ channel: 'a2a', name: 'fake-agent', trust: 'internal-session' }).trust, 'external');
  });

  test('internal-session: a2a by name or alias; unknown agents are external', () => {
    assert.deepEqual(actor({ channel: 'a2a', name: 'fake builder (old name)' }), {
      kind: 'session',
      id: 'session:fake-builder',
      trust: 'internal-session',
      channel: 'a2a',
      excluded: false,
      verified: true,
    });
    assert.equal(actor({ channel: 'a2a', name: 'fake-reader' }).verified, false);
    assert.deepEqual(actor({ channel: 'a2a', name: 'nobody' }), { kind: 'session', trust: 'external', channel: 'a2a', excluded: false, verified: false });
  });

  test("system: Ottis's own jobs are internal-session", () => {
    assert.deepEqual(actor({ channel: 'system' }), { kind: 'system', id: 'system:ottis', trust: 'internal-session', channel: 'system', excluded: false });
    assert.deepEqual(actor({ channel: 'system', sessionId: 'session:ottis' }), {
      kind: 'session',
      id: 'session:ottis',
      trust: 'internal-session',
      channel: 'system',
      excluded: false,
      verified: false,
    });
    assert.throws(() => resolveActor({ channel: 'system', sessionId: 'session:fake-agent' }, dir), /not Ottis's own session/);
  });

  test('files are always external; an unknown channel throws', () => {
    assert.deepEqual(actor({ channel: 'file' }), { kind: 'system', trust: 'external', channel: 'file', excluded: false });
    assert.throws(() => resolveActor({ channel: 'email' }, dir), /unknown channel/);
    assert.throws(() => resolveActor(undefined, dir), /unknown channel/);
  });
});

describe('engine: fake data only', () => {
  test('this file holds fake ids and numbers only', () => {
    assert.deepEqual(nonFakeData(readText('tests/rules/engine.test.js')), []);
  });
});
