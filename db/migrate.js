// Runs pending migrations in order, then syncValidators (docs/phase-1.md §7).
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { COLLECTIONS } from './collections.js';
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
 * @param db  a mongodb Db
 * @param opts.migrations  override the migration list (tests)
 * @returns {{ applied: string[], validators: { modelHash: string }, lockedRules: { upserted, modified } }}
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
  return { applied, validators, lockedRules };
}
