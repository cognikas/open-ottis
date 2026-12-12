// Runs the integration tests against ottis_test (sets OTTIS_TEST_DB=1).
import { spawnSync } from 'node:child_process';

const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', 'tests/db/*.test.js'], {
  stdio: 'inherit',
  env: { ...process.env, OTTIS_TEST_DB: '1' },
});
process.exit(r.status ?? 1);
