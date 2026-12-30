// Applies pending migrations and syncs the validators on the database "ottis":  pnpm migrate
// Runs as ottis_migrate; reads .env at run time; the password is a driver option, never printed.
import { MongoClient } from 'mongodb';
import { migrate } from '../db/migrate.js';
import { readEnv } from './lib/env.mjs';

const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port, OTTIS_MONGO_MIGRATE_PASSWORD: password } = readEnv(
  new URL('../.env', import.meta.url),
  ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_MIGRATE_PASSWORD'],
);
if (!host || !port || !password) {
  console.error('migrate: OTTIS_BIND, OTTIS_MONGO_PORT and OTTIS_MONGO_MIGRATE_PASSWORD must be set in .env');
  process.exit(1);
}

const client = new MongoClient(`mongodb://${host}:${port}/ottis?directConnection=true`, {
  auth: { username: 'ottis_migrate', password },
  authSource: 'admin',
  serverSelectionTimeoutMS: 5000,
});

try {
  await client.connect();
  const { applied, validators, lockedRules, views } = await migrate(client.db('ottis'));
  console.log(`migrate: applied ${applied.length ? applied.join(', ') : 'nothing'}`);
  console.log(`migrate: validators synced (model ${validators.modelHash.slice(0, 12)})`);
  console.log(`migrate: locked rules upserted ${lockedRules.upserted}, changed ${lockedRules.modified}`);
  console.log(`migrate: views checked ${views.checked}, put back ${views.fixed}`);
} catch (err) {
  console.error(`migrate: failed: ${err.name}: ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.close();
}
