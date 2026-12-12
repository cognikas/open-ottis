// Shared by the events tests: a fake policy (gate fixture directory, peer session, partner, pass-all group), fake
// WhatsApp ids, and OpenWA-like message builders. Not a test file. Fake data only.
import { readFileSync } from 'node:fs';
import { buildDirectory, defaultRules } from '../../rules/index.js';

const fixture = (p) => JSON.parse(readFileSync(new URL(`../fixtures/${p}`, import.meta.url), 'utf8'));
const STAMP = { createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-01T12:00:00.000Z' };

/** The zone of the fake policy's settings. */
export const TEST_TZ = 'America/Bogota';

export const WA = Object.freeze({
  group: '120363000000000001@g.us', // chat:fake-group, address-gated
  passallGroup: '120363000000000004@g.us', // chat:fake-passall-group, pass-all
  unlisted: '120363000000000002@g.us',
  ottis: '000000000000010@lid',
  carlos: '000000000000002@lid', // person:fake-owner (carlos-whatsapp); chat:fake-owner-main (mode carlos)
  partner: '000000000000011@lid', // person:fake-partner (allowlisted)
  stranger: '000000000000013@lid', // nobody in the directory
  tester: '000000000000020@lid', // person:fake-tester, chat:fake-tester (a DM)
  passallDm: '000000000000030@lid', // chat:fake-passall, a pass-all DM with nobody in the directory
  excluded: '000000000000099@lid',
});

/** The policy documents, as the collections hold them. */
export function policyDocs() {
  const docs = fixture('gate/directory.json');
  const seeded = new Map(fixture('gate/seeded-rules.json').map((r) => [r._id, r]));
  return {
    settings: [{ ...docs.settings, timezone: TEST_TZ }],
    sessions: [...docs.sessions, fixture('model/session/valid-peer.json')],
    persons: [...docs.persons, { _id: 'person:fake-partner', name: 'Fake Partner', waIds: [WA.partner], trust: 'allowlisted-person', excluded: false, ...STAMP }],
    chats: [
      ...docs.chats,
      {
        _id: 'chat:fake-passall-group',
        name: 'Fake Pass-all Group',
        type: 'group',
        waIds: [WA.passallGroup],
        monitoring: { mode: 'pass-all', watchOnly: false, triage: 'off', grantId: 'grant:20261201-fake-passall-group-monitor' },
        replyPolicy: 'answer-addressed',
        ...STAMP,
      },
    ],
    routes: docs.routes,
    grants: [
      ...docs.grants,
      {
        _id: 'grant:20261201-fake-passall-group-monitor',
        kind: 'monitor',
        by: { personId: 'person:fake-owner', channel: 'session', words: 'yes, every text from the fake group', at: '2026-12-01T12:00:00.000Z' },
        scope: 'Every text in Fake Pass-all Group wakes Ottis.',
        appliesTo: { chatIds: ['chat:fake-passall-group'] },
        validFrom: '2026-12-01T12:00:00.000Z',
        validUntil: null,
        status: 'active',
        createdAt: '2026-12-01T12:00:00.000Z',
      },
    ],
    // Every default rule (the loader needs the locked ones), with the gate fixture's seeded values.
    rules: defaultRules().map((r) => seeded.get(r._id) ?? r),
  };
}

export const directory = () => buildDirectory(policyDocs());
export const ruleset = () => ({ version: 'events-fixture', rules: policyDocs().rules });

let n = 0;
/** A fresh stanza key (hex letters only, so it never looks like a number). */
export function freshKey() {
  n += 1;
  let s = '';
  for (let i = 0, x = n; i < 8; i++, x = Math.floor(x / 6)) s = 'ABCDEF'[x % 6] + s;
  return `3EB0${s}AAAA`;
}

/** An OpenWA message payload, as rules/gate.js reads it. `ts` in seconds. */
export function waMsg({ chat = WA.group, sender = WA.partner, body = 'Ottis, can you check the fake invoice?', key = freshKey(), ts, ...over } = {}) {
  const dm = !chat.endsWith('@g.us');
  return {
    id: `false_${chat}_${key}${dm ? '' : `_${sender}`}`,
    chatId: chat,
    from: dm ? sender : chat,
    ...(dm ? {} : { author: sender }),
    fromMe: false,
    type: 'chat',
    body,
    ...(ts !== undefined ? { timestamp: ts } : {}),
    mentionedJidList: [],
    isForwarded: false,
    ...over,
  };
}
