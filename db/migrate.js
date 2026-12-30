// Runs pending migrations in order, then syncValidators (docs/phase-1.md §7), then puts back the locked rules and the read-only views.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { COLLECTIONS } from './collections.js';
// The latest definition of every view: a later migration that changes or adds a view must move this import to itself
// (or export the views from one module both use), else assertViews puts the old definition back on every run.
import readViews from './migrations/0009-read-views.js';
import { defaultRules } from '../rules/index.js';
import { toMongoSchema } from './to-mongo-schema.js';

const MIGRATIONS_DIR = new URL('./migrations/', import.meta.url);
const MODEL_DIR = new URL('../model/', import.meta.url);

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

// Each migration is { id, up, checksum }; the checksum detects an edited applied migration.
export async function loadMigrations() {
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}-.+\.js$/.test(f)).sort();
  const out = [];
  for (const f of files) {
    const url = new URL(f, MIGRATIONS_DIR);
    const m = (await import(url.href)).default;
    if (m.id !== f.slice(0, -'.js'.length)) {
      throw new Error(`migration file ${f} exports id ${JSON.stringify(m.id)}; it must match the file name`);
    }
    out.push({ ...m, checksum: sha256(readFileSync(url)) });
  }
  return out;
}

const CHECKSUM_ALGO = 'file-sha256';

export function loadValidators() {
  const schemas = readdirSync(MODEL_DIR)
    .filter((f) => f.endsWith('.schema.json'))
    .map((f) => JSON.parse(readFileSync(new URL(f, MODEL_DIR), 'utf8')));
  const byName = Object.fromEntries(schemas.map((s) => [s.$id.split(':').pop(), s]));
  return Object.fromEntries(
    Object.entries(COLLECTIONS).map(([coll, entity]) => [coll, toMongoSchema(byName[entity], schemas)]),
  );
}

export async function syncValidators(db) {
  const validators = loadValidators();
  for (const [coll, validator] of Object.entries(validators)) {
    await db.command({
      collMod: coll,
      validator,
      validationLevel: 'strict',
      validationAction: 'error',
    });
  }
  const modelHash = sha256(JSON.stringify(validators));
  await db.collection('migrations').replaceOne(
    { _id: 'validators' },
    { _id: 'validators', modelHash, appliedAt: new Date() },
    { upsert: true },
  );
  return { modelHash };
}

// Puts back every locked default rule; writes nothing else.
export async function assertLockedRules(db) {
  const result = { upserted: 0, modified: 0 };
  for (const rule of defaultRules().filter((r) => r.locked === true)) {
    const r = await db.collection('rules').replaceOne({ _id: rule._id }, rule, { upsert: true });
    result.upserted += r.upsertedCount;
    result.modified += r.modifiedCount;
  }
  return result;
}

/**
 * Puts back each read-only view as its latest migration defines it (docs/phase-3.md §6: they are what the listener and
 * the loop may read); writes nothing for a view that matches. A collection holding a view's name stops the run.
 */
export async function assertViews(db, views = readViews.views) {
  const found = new Map((await db.listCollections({ name: { $in: Object.keys(views) } }).toArray()).map((c) => [c.name, c]));
  const result = { checked: 0, fixed: 0 };
  for (const [name, { viewOn, pipeline }] of Object.entries(views)) {
    const c = found.get(name);
    result.checked += 1;
    if (c && c.type !== 'view') throw new Error(`${name} exists and is not a view; stopping`);
    if (c && c.options?.viewOn === viewOn && isDeepStrictEqual(c.options?.pipeline, pipeline)) continue;
    if (c) await db.command({ collMod: name, viewOn, pipeline });
    else await db.createCollection(name, { viewOn, pipeline });
    result.fixed += 1;
  }
  return result;
}

/**
 * @param db  a mongodb Db
 * @param opts.migrations  override the migration list (tests)
 * @returns {{ applied: string[], validators: { modelHash: string }, lockedRules: { upserted, modified }, views: { checked, fixed } }}
 */
export async function migrate(db, { migrations } = {}) {
  const list = migrations ?? (await loadMigrations());
  const log = db.collection('migrations');
  const done = new Map((await log.find({ _id: { $ne: 'validators' } }).toArray()).map((d) => [d._id, d]));
  for (const id of done.keys()) {
    if (!list.some((m) => m.id === id)) throw new Error(`migration ${id} was applied but is missing from db/migrations`);
  }
  const applied = [];
  for (const m of list) {
    const prev = done.get(m.id);
    if (prev) {
      if (prev.checksumAlgo !== CHECKSUM_ALGO) {
        throw new Error(`migration ${m.id} has no ${CHECKSUM_ALGO} checksum record; stopping`);
      }
      if (prev.checksum !== m.checksum) {
        throw new Error(`migration ${m.id} changed after it was applied (checksum mismatch); write a new migration`);
      }
      continue;
    }
    await m.up(db);
    await log.insertOne({ _id: m.id, appliedAt: new Date(), checksum: m.checksum, checksumAlgo: CHECKSUM_ALGO });
    applied.push(m.id);
  }
  const validators = await syncValidators(db);
  const lockedRules = await assertLockedRules(db);
  const views = await assertViews(db);
  return { applied, validators, lockedRules, views };
}
