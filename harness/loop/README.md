# harness/loop/ (phase 3)

Ottis's main loop: a persistent process on the box machine that drives the local model.

Test runner: `node scripts/loop-2b.mjs --dry-run` (docs/phase-2b.md §12). The core is `core.js` (runEvent, createLoop).

- It reads events from the durable queue (the database), in order, with acks.
- It calls the box's `/v1/messages` with the tool definitions served by `ottis-tools`, and the tools service carries out each call.
- **Trust:** it never asserts an actor or a trust level. It passes the id of the event that woke it, and the tools work out who acted.
- **Wakes:** one wake is one trace id, logged as one JSON line per event (a wakes collection comes in phase 3).
- **State:** held in the database, not in the model's context, so the prompt stays small and its prefix stable.
- **Box slots:** one at a time, shared with the tools' digests.
- It has health checks and alerts.

## The process

`main.js` is the entry point (`node harness/loop/main.js`); `run.js` is the runner (`createRunner`): it calls `loop.next()` until a signal or a halt, backing off when idle, paused or failing (a stop signal ends a wait at once but never cuts an event). Exit 0 on SIGINT/SIGTERM, 1 on a halt or a config error. It logs JSON lines (ids, states, codes, counts) to stdout.

Environment: `OTTIS_LOOP_TOKEN_FILE` (read per request), `OTTIS_LOOP_MONGO_URL` and `OTTIS_LOOP_MONGO_PASSWORD_FILE` (the `ottis_loop` user), `OTTIS_LOOP_TOOLS_URL` (required), `OTTIS_LOOP_DB` (`ottis` default or `ottis_test`), `OTTIS_SOUL_FILE` (optional, read once), plus the `OTTIS_BOX_*` variables.

The system prompt (`harness/prompts/system.js`) lists people's names from the read-only view `loop_names` (migration 0009, `names.js`): `ottis_loop` may read the view, never `persons`. It is read at start and every 5 minutes; a failed read keeps the last names (none before the first), and is logged with its error's name. The prompt is built per event, so the same names give the same text.

A second SIGINT/SIGTERM is left to Node's default and ends the process at once, even mid-event: the escape hatch.

The loop takes its Mongo password from a file (`OTTIS_LOOP_MONGO_PASSWORD_FILE`); `.env.example` and compose still pass `OTTIS_MONGO_LOOP_PASSWORD` as an env variable, but only to the 2B test kit.
