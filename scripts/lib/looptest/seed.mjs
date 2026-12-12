// Seeds ottis_test for the 2B run: the fake policy, the owner user and a superadmin, and one loop
// token and one session token made at run time (hash only stored). Refuses any other database
// (the caller's handle is checked first); tokens are returned, never printed.
import { randomBytes } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { migrate } from '../../../db/migrate.js';
import { POLICY_META, POLICY_VERSION_ID } from '../../../db/collections.js';
import { apikeyDoc } from '../../../tests/tools/helpers.js';
import { sessionPolicyDocs } from '../../../tests/tools/session-helpers.js';

export const TEST_DB = 'ottis_test';
const DAY = 24 * 60 * 60 * 1000;
const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/** ottis_ and 64 random letters. */
export function newToken() {
  const bytes = randomBytes(64);
  return `ottis_${Array.from(bytes, (b) => LETTERS[b % LETTERS.length]).join('')}`;
}

export function assertTestDb(db) {
  if (db.databaseName !== TEST_DB) throw new Error(`loop-2b: refusing database ${JSON.stringify(String(db.databaseName)).slice(0, 40)}; only ${TEST_DB}`);
}

const DATA = ['rules', 'settings', 'sessions', 'persons', 'chats', 'routes', 'grants'];
const RUN = ['events', 'ottistools_actions', 'ottistools_questions', 'ottistools_approvals', 'ottistools_inbox', 'ottistools_media', 'ottistools_talk', 'ottistools_ratelimit', 'ottistools_audit', 'ottismanager_alerts', 'ottismanager_presence', 'betterauth_apikey', 'betterauth_user'];

/**
 * @param {import('mongodb').Db} adb  ottis_test, as the admin (migrate) user
 * @param {{now: Date, drop?: boolean}} opts  drop: start from an empty database; else the collections are emptied
 */
export async function seedTestDb(adb, { now, drop = false }) {
  assertTestDb(adb);
  if (drop) await adb.dropDatabase();
  await migrate(adb);
  for (const c of [...DATA, ...RUN]) await adb.collection(c).deleteMany({});
  for (const [coll, list] of Object.entries(sessionPolicyDocs({ routeOut: true }))) if (list.length) await adb.collection(coll).insertMany(list);
  const carlosId = new ObjectId();
  const ownerId = new ObjectId();
  const user = (id, over) => ({ _id: id, email: `fake-${id.toHexString()}@example.test`, name: 'Fake user', role: 'superadmin', twoFactorEnabled: true, banned: false, emailVerified: true, createdAt: now, updatedAt: now, ...over });
  await adb.collection('betterauth_user').insertMany([user(carlosId, { ottisCarlos: true }), user(ownerId)]);
  const tokens = { loop: newToken(), session: newToken() };
  const expiresAt = new Date(now.getTime() + 30 * DAY);
  await adb.collection('betterauth_apikey').insertMany([apikeyDoc(tokens.loop, 'loop', { _id: ownerId }, { expiresAt }), apikeyDoc(tokens.session, 'session', { _id: ownerId }, { expiresAt })]);
  await adb.collection('ottistools_state').updateOne({ _id: 'state' }, { $set: { running: true } }, { upsert: true });
  // a running tools service reloads the policy when this version moves
  await adb.collection(POLICY_META).updateOne({ _id: POLICY_VERSION_ID }, { $inc: { n: 1 } });
  return { tokens, carlosId };
}

/** Empties what drives the limits and the record between scenarios (the audit and the events stay). */
export async function clearForScenario(adb) {
  assertTestDb(adb);
  for (const c of ['ottistools_actions', 'ottistools_questions', 'ottistools_approvals', 'ottistools_inbox', 'ottistools_ratelimit', 'ottistools_talk', 'ottistools_media', 'ottismanager_presence']) await adb.collection(c).deleteMany({});
}
