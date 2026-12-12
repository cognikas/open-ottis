// Connects to the local Ottis Mongo as the app user and pings it:  pnpm db:ping
// Reads .env (OTTIS_BIND, OTTIS_MONGO_PORT, OTTIS_MONGO_APP_PASSWORD); the password is a driver
// option, never put in a URI, never printed.
import { MongoClient } from 'mongodb';
import { readEnv } from './lib/env.mjs';

const { OTTIS_BIND: host, OTTIS_MONGO_PORT: port, OTTIS_MONGO_APP_PASSWORD: password } = readEnv(
  new URL('../.env', import.meta.url),
  ['OTTIS_BIND', 'OTTIS_MONGO_PORT', 'OTTIS_MONGO_APP_PASSWORD'],
);
if (!host || !port || !password) {
  console.error('db-ping: OTTIS_BIND, OTTIS_MONGO_PORT and OTTIS_MONGO_APP_PASSWORD must be set in .env');
  process.exit(1);
}

// directConnection: the replica-set member is advertised as mongo:27017 (compose network only)
const client = new MongoClient(`mongodb://${host}:${port}/ottis?directConnection=true`, {
  auth: { username: 'ottis', password },
  authSource: 'admin',
  serverSelectionTimeoutMS: 5000,
});

try {
  await client.connect();
  const db = client.db('ottis');
  await db.command({ ping: 1 });
  const { version } = await db.admin().command({ buildInfo: 1 });
  const collections = await db.listCollections({}, { nameOnly: true }).toArray();
  console.log(`db-ping: ok (mongod ${version}, db ottis, ${collections.length} collections)`);
} catch (err) {
  console.error(`db-ping: failed: ${err.name}: ${err.message}`);
  process.exitCode = 1;
} finally {
  await client.close();
}
