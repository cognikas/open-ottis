# harness/listener/ (phase 3)

Turns live OpenWA frames into events: the gate, then an insert. Offline core only; the socket and the database user come next.

- `frames.js`: one socket.io frame to the message payload `waRawFromMessage` takes (`message.received` only, known fields only), or null.
- `admit.js`: the gate for one message (wake, then deliver) and the insert doc. Shared with `scripts/inject-event.mjs`, so the injector tests the same code. The doc comes from code constants and `raw` alone.
- `listener.js`: `createListener({frames, loadPolicy, sentKeys, insert, log})`. Frames in order; Ottis's own sends are skipped; one bad frame never stops it; a duplicate key (11000) is counted. Returns counters.
- **Writes:** only the fields of an inserted event (docs/phase-2b.md §4.1); the tools seal it and work out actor, addressed and view.
- **Logs:** ids, codes and gate reasons only, never text or numbers.
- **Not here yet:** the socket.io client, and the listener's own insert-only database user.

Tests: `tests/listener/`.
