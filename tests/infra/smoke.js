// Smoke test for Mongo + mongot: $vectorSearch and $search on a throwaway collection (ottis_test.smoke_test).
//   docker compose run --rm --name ottis-test-smoke smoke   (profile "test"; the password is a Docker secret)
// Exits non-zero on any failure.

const fs = require('fs');
let pass = fs.readFileSync('/run/secrets/mongo_migrate_password', 'utf8');
if (pass.endsWith('\n')) pass = pass.slice(0, -1);
const user = 'ottis_migrate'; // readWrite + dbAdmin on ottis_test only; the runtime user cannot do this

const TIMEOUT_MS = 180000;
const conn = new Mongo('mongodb://mongo:27017/?directConnection=true');
if (!conn.getDB('admin').auth(user, pass)) {
  print('authentication failed');
  quit(1);
}
const coll = conn.getDB('ottis_test').getCollection('smoke_test');

function fail(msg) {
  print(`SMOKE FAIL: ${msg}`);
  try { coll.drop(); } catch { /* ignore */ }
  quit(1);
}

function waitFor(label, fn) {
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < TIMEOUT_MS) {
    try {
      const r = fn();
      if (r) return r;
      last = 'not ready';
    } catch (e) {
      last = String(e.message);
    }
    sleep(2000);
  }
  fail(`timeout waiting for ${label} (${last})`);
}

coll.drop();
coll.insertMany([
  { _id: 1, text: 'the quick brown fox jumps over the lazy dog', embedding: [1, 0, 0, 0] },
  { _id: 2, text: 'pack my box with five dozen liquor jugs', embedding: [0, 1, 0, 0] },
  { _id: 3, text: 'sphinx of black quartz judge my vow', embedding: [0, 0, 1, 0] },
]);

coll.createSearchIndex({
  name: 'smoke_vec',
  type: 'vectorSearch',
  definition: { fields: [{ type: 'vector', path: 'embedding', numDimensions: 4, similarity: 'cosine' }] },
});
coll.createSearchIndex({
  name: 'smoke_text',
  type: 'search',
  definition: { mappings: { dynamic: true } },
});

waitFor('search indexes to be queryable', () => {
  const idx = coll.aggregate([{ $listSearchIndexes: {} }]).toArray();
  return ['smoke_vec', 'smoke_text'].every((n) => idx.some((i) => i.name === n && i.queryable === true));
});

// Indexes can be queryable a moment before the documents are visible, so retry the queries.
const vec = waitFor('$vectorSearch result', () => {
  const r = coll
    .aggregate([
      { $vectorSearch: { index: 'smoke_vec', path: 'embedding', queryVector: [0.9, 0.1, 0, 0], numCandidates: 10, limit: 1 } },
      { $project: { _id: 1 } },
    ])
    .toArray();
  return r.length ? r : null;
});
if (vec[0]._id !== 1) fail(`$vectorSearch returned _id ${vec[0]._id}, expected 1`);

const txt = waitFor('$search result', () => {
  const r = coll
    .aggregate([{ $search: { index: 'smoke_text', text: { query: 'quartz', path: 'text' } } }, { $project: { _id: 1 } }])
    .toArray();
  return r.length ? r : null;
});
if (txt.length !== 1 || txt[0]._id !== 3) fail(`$search returned ${JSON.stringify(txt)}, expected only _id 3`);

coll.drop();
print('SMOKE OK: $vectorSearch and $search work');
