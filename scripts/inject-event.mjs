// The test injector (docs/phase-2b.md §4.1, §4.2): fake WhatsApp messages into ottis_test.events,
// through the real gate (wake, then deliver; only a message both allow becomes an event).
//
//   node scripts/inject-event.mjs <messages.json> [--now <ISO time>]
//
// The file is a JSON array of {msg, sentKeys?, isFollowUp?, paused?, rateLimited?}: msg is an OpenWA
// message payload, the rest are the gate's other inputs. Fake data only. An event's time is its
// message's timestamp, else now plus its index in ms.
// Connects as ottis_inject (OTTIS_MONGO_INJECT_PASSWORD in .env, never printed), which can only
// insert events and read the policy on ottis_test (infra/mongo/init.js). The terminal shows the
// verdict, the deciding rule and reason, and the event id per message: no text, no WhatsApp id.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { loadPolicy } from '../db/load-policy.js';
import { decide, deliverRequest, wakeRequest } from '../rules/index.js';
import { readEnv } from './lib/env.mjs';
import { expiresAtFor, newEventId, TEST_DB, timeZoneOf } from '../tools/events/model.ts';
import { messageFromWaRaw, waDedupeKey, waRawFromMessage } from '../tools/events/raw.ts';

export const INJECT_DB = TEST_DB;
const MAX_MESSAGES = 200;
const ENV = new URL('../.env', import.meta.url);

/** Throws unless the database is ottis_test: the injector never writes anywhere else. */
export function assertTestDb(name) {
  if (name !== INJECT_DB) throw new Error(`inject-event: refusing database ${JSON.stringify(String(name)).slice(0, 40)}; only ${INJECT_DB}`);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Runs the gate on each entry and inserts the woken ones; one result per entry:
 * {woken: true, eventId, reason} | {woken: true, duplicate: true, reason} | {woken: false, step, ruleId, reason}.
 * `db` must be ottis_test (checked first); `now` is a Date.
 */
export async function injectMessages(db, entries, { now = new Date() } = {}) {
  assertTestDb(db.databaseName);
  if (!Array.isArray(entries) || entries.length > MAX_MESSAGES) throw new TypeError(`inject-event: the file must hold an array of at most ${MAX_MESSAGES} messages`);
  const nowIso = now.toISOString();
  const { ruleset, directory } = await loadPolicy(db);
  const events = db.collection('events');
  const out = [];
  for (const [i, entry] of entries.entries()) {
    if (!isObject(entry) || !isObject(entry.msg)) {
      out.push({ woken: false, step: 'input', ruleId: null, reason: 'not-a-message' });
      continue;
    }
    const raw = waRawFromMessage(entry.msg);
    if (!raw) {
      out.push({ woken: false, step: 'input', ruleId: null, reason: 'no-id-chat-or-sender' });
      continue;
    }
    // the gate sees exactly what the event will hold
    const wake = wakeRequest({ msg: messageFromWaRaw(raw), sentKeys: entry.sentKeys ?? [], isFollowUp: entry.isFollowUp ?? false }, directory, nowIso);
    const w = decide(wake, ruleset);
    if (w.verdict !== 'allow') {
      out.push({ woken: false, step: 'wake', ruleId: w.ruleId, reason: w.reason });
      continue;
    }
    const chatRef = wake.target.id ?? raw.chat;
    const deliver = deliverRequest({ chat: chatRef, sender: raw.sender, wakeReason: w.reason, paused: entry.paused ?? false, rateLimited: entry.rateLimited ?? null }, directory, nowIso);
    const d = decide(deliver, ruleset);
    if (d.verdict !== 'allow') {
      out.push({ woken: false, step: 'deliver', ruleId: d.ruleId, reason: d.reason });
      continue;
    }
    const own = typeof raw.timestamp === 'number' ? new Date(raw.timestamp * 1000) : null;
    const at = own && !Number.isNaN(own.getTime()) ? own : new Date(now.getTime() + i);
    const doc = {
      _id: newEventId(at, timeZoneOf(directory)),
      kind: 'wa-message',
      source: 'injector',
      at,
      expiresAt: expiresAtFor(at, directory),
      dedupeKey: waDedupeKey(chatRef, raw),
      raw,
      status: 'new',
    };
    try {
      await events.insertOne(doc);
      out.push({ woken: true, eventId: doc._id, reason: w.reason });
    } catch (err) {
      if (err?.code !== 11000) throw err;
      out.push({ woken: true, duplicate: true, reason: w.reason });
    }
  }
  return out;
}

function parseArgs(argv) {
  const opts = { file: null, now: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--now') opts.now = argv[++i];
    else if (!a.startsWith('--') && opts.file === null) opts.file = a;
    else throw new Error(`inject-event: unknown argument ${JSON.stringify(a).slice(0, 40)}`);
  }
  if (!opts.file) throw new Error('inject-event: usage: node scripts/inject-event.mjs <messages.json> [--now <ISO time>]');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const now = opts.now ? new Date(opts.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error('inject-event: --now must be an ISO time');
  const entries = JSON.parse(readFileSync(resolve(opts.file), 'utf8'));
  const env = readEnv(ENV, ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_INJECT_PASSWORD']);
  const password = env.OTTIS_MONGO_INJECT_PASSWORD;
  if (!password || password.length < 16) throw new Error('inject-event: OTTIS_MONGO_INJECT_PASSWORD is not set in .env (and mongo-init must have created ottis_inject)');
  const client = new MongoClient(`mongodb://${env.OTTIS_BIND}:${env.OTTIS_MONGO_PORT}/${INJECT_DB}?directConnection=true`, {
    auth: { username: 'ottis_inject', password },
    authSource: 'admin',
    appName: 'ottis-inject',
    serverSelectionTimeoutMS: 5000,
  });
  try {
    await client.connect();
    const results = await injectMessages(client.db(INJECT_DB), entries, { now });
    results.forEach((r, i) => {
      if (r.woken) console.log(`#${i + 1}: woken (${r.reason}): ${r.duplicate ? 'already an event' : r.eventId}`);
      else console.log(`#${i + 1}: not woken at ${r.step} (${r.ruleId ?? '-'}: ${r.reason})`);
    });
  } finally {
    await client.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // print our own messages only: a driver error could quote a host
    console.error(err instanceof Error && err.message.startsWith('inject-event') ? err.message : `inject-event: failed (${err?.name ?? 'unknown'})`);
    process.exit(1);
  });
}
