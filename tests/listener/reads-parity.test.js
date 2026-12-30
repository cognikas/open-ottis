// The listener's follow-up (the tools' rule, tools/events/view.ts isFollowUp, run over migration 0009's views) decides as
// the tools do over the collections, on the same data, case by case (docs/phase-3.md §6). Offline: the in-memory database
// for the tools, the views served over the same documents for the listener. Fake chats, ids and numbers only.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createReads } from '../../harness/listener/reads.js';
import { ACTIONS, EVENTS, LISTEN_EVENTS, LISTEN_SENT_ACTIONS } from '../../tools/events/model.ts';
import { isFollowUp } from '../../tools/events/view.ts';
import { directory, ruleset, WA } from '../tools/events-helpers.js';
import { memDb } from '../tools/send-helpers.js';
import { matches, viewRows } from './view-helpers.js';

const NOW = new Date('2026-12-10T15:00:00.000Z');
const at = (ms) => new Date(NOW.getTime() + ms);
const SEC = 1000;
const HOUR = 3600 * SEC;
const WINDOW = 45; // the fixture's followUpWindowSec

/** The listener's database: only the views, over the tools' documents. */
function viewsOf(mem) {
  const source = { [LISTEN_SENT_ACTIONS]: ACTIONS, [LISTEN_EVENTS]: EVENTS };
  return {
    collection(name) {
      if (!(name in source)) throw Object.assign(new Error('not authorized'), { code: 13 });
      const rows = () => viewRows(name, mem.docs(source[name]));
      return {
        find(filter) {
          let list = rows().filter((d) => matches(d, filter));
          const c = {
            sort(spec) {
              const [[k, dir]] = Object.entries(spec);
              list = [...list].sort((a, b) => (a[k] < b[k] ? -dir : a[k] > b[k] ? dir : 0));
              return c;
            },
            limit(n) {
              list = list.slice(0, n);
              return c;
            },
            toArray: async () => list,
          };
          return c;
        },
        findOne: async (filter) => rows().find((d) => matches(d, filter)) ?? null,
      };
    },
  };
}

const EARLIER = 'evt:20261210-earlier001';
const base = {
  event: { _id: EARLIER, kind: 'wa-message', at: at(-30 * SEC), chatId: 'chat:fake-group', addressed: true, raw: { chat: WA.group, sender: WA.partner, body: 'fake text the view never shows' } },
  action: { eventId: EARLIER, toolUseId: 'toolu_fake1', tool: 'send_message', status: 'sent', at: at(-20 * SEC), sentAt: at(-20 * SEC), chatId: 'chat:fake-group', sentKeys: ['3EB0AAAAAAAAAAAA'], text: 'fake answer' },
};

// Each case changes the base (the earlier event, Ottis's action under it, or the new message's sender and time), and says
// what both must answer.
const CASES = {
  'the base: a follow-up': [{}, true],
  'another sender': [{ sender: WA.tester }, false],
  'the earlier event not addressed': [{ event: { addressed: false } }, false],
  'the earlier event not taken in yet': [{ event: { chatId: undefined, addressed: undefined } }, false],
  'the earlier event in another chat': [{ event: { chatId: 'chat:fake-passall-group' } }, false],
  'the earlier event over 24 h old': [{ event: { at: at(-25 * HOUR) } }, false],
  'the earlier event after the message': [{ event: { at: at(10 * SEC) } }, false],
  'the earlier event a reminder of the chat': [{ event: { kind: 'reminder', raw: { chatId: 'chat:fake-group', addressed: true, note: 'fake note' } } }, false],
  'the action drafted (shadow)': [{ action: { status: 'drafted', sentAt: undefined, sentKeys: [] } }, false],
  'the action failed': [{ action: { status: 'failed' } }, false],
  'the action unknown, with a sent time': [{ action: { status: 'unknown' } }, false],
  'the action in another chat': [{ action: { chatId: 'chat:fake-passall-group' } }, false],
  'the action before the window': [{ action: { sentAt: at(-(WINDOW + 1) * SEC) } }, false],
  'the action at the window edge': [{ action: { sentAt: at(-WINDOW * SEC) } }, true],
  'the action after the message': [{ action: { sentAt: at(1 * SEC) } }, false],
  'the action under another event': [{ action: { eventId: 'evt:20261210-other00001' } }, false],
  'the message itself is late (written 40 s ago)': [{ messageAt: at(-40 * SEC) }, false],
  'the message late, after the earlier event and the send': [{ messageAt: at(-10 * SEC) }, true],
};

const withOver = (doc, over = {}) => {
  const out = { ...doc, ...over };
  for (const [k, v] of Object.entries(over)) if (v === undefined) delete out[k];
  return out;
};

describe("the follow-up: the listener's reads over the views decide as the tools' rule over the collections", () => {
  const dir = directory();
  for (const [label, [c, expected]] of Object.entries(CASES)) {
    test(`${label}: ${expected}`, async () => {
      const mem = memDb();
      mem.docs(EVENTS).push(withOver(base.event, c.event));
      mem.docs(ACTIONS).push(withOver(base.action, c.action));
      const sender = c.sender ?? WA.partner;
      const messageAt = c.messageAt ?? NOW;
      const tools = await isFollowUp(mem.db, { _id: 'evt:20261210-newmessage', at: messageAt }, 'chat:fake-group', sender, WINDOW);
      const reads = createReads({ db: viewsOf(mem), now: () => NOW, load: async () => ({ ruleset: ruleset(), directory: dir }) });
      assert.equal(tools, expected, 'the tools');
      assert.equal(await reads.isFollowUp(WA.group, sender, messageAt), expected, 'the listener');
    });
  }

  test('the views carry only what the rule reads: no text, no raw but the sender, no action but its ids, keys and times', () => {
    const [e] = viewRows(LISTEN_EVENTS, [base.event]);
    assert.deepEqual(e, { _id: EARLIER, chatId: 'chat:fake-group', addressed: true, at: base.event.at, raw: { sender: WA.partner } });
    const [a] = viewRows(LISTEN_SENT_ACTIONS, [base.action, { ...base.action, status: 'drafted' }]);
    assert.deepEqual(a, { chatId: 'chat:fake-group', eventId: EARLIER, sentKeys: ['3EB0AAAAAAAAAAAA'], sentAt: base.action.sentAt, status: 'sent' });
    assert.equal(viewRows(LISTEN_SENT_ACTIONS, [{ ...base.action, status: 'drafted' }, { ...base.action, status: 'unknown' }]).length, 0);
  });
});
