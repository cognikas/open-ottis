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
