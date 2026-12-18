# harness/listener/ (phase 3)

Turns live OpenWA frames into events: the gate, then an insert, as the database user `ottis_listen` (docs/phase-3.md §5).

**`ottis_test` only, until P4c.** An event's sender is taken as written and the tools trust it, so `ottis_listen` has no grant on `ottis` until P4c confirms Carlos's messages with OpenWA. With `OTTIS_LISTEN_DB=ottis` the process starts, and the database refuses its reads and inserts.

- `frames.js`: one socket.io frame to the message payload `waRawFromMessage` takes (`message.received` only, known fields only), or null.
- `admit.js`: the gate for one message (wake, then deliver) and the insert doc. Shared with `scripts/inject-event.mjs`, so the injector tests the same code. The doc comes from code constants and `raw` alone.
- `listener.js`: `createListener({frames, loadPolicy, sentKeys, state, insert, log})`. Frames in order; Ottis's own sends are skipped; one bad frame never stops it; a duplicate key (11000) is counted, any other failed insert is an error. `sentKeys(chat, keys)` answers which of the message's own and quoted keys Ottis sent; `state(chat, sender, at)` gets the event's time. Returns counters.
- `transport.js`: `createFrameSource({url, sessionId, apiKey, io, signal, log, maxBuffer})`, the OpenWA `/events` socket as the listener's frames. Capped backoff, re-subscribe, bounded buffer (drops the oldest, counted), gaps logged; catch-up is the `onGap` hook, not built. Tests: `tests/listener/transport.test.js`.
- `reads.js`: `createReads({db})`, the gate's inputs within `ottis_listen`'s grant: the policy (`db/load-policy.js`, read again every 30 s; a failed read keeps the last good one and is logged as stale every 10th try), Ottis's sent keys (`ottistools_actions`), and the follow-up window, from the message's time, over the events this process inserted. `paused` is always false: while Ottis is stopped, events queue.
- `main.js`: the process. Joins the four above and inserts into `events`.
- **Writes:** only the fields of an inserted event (docs/phase-2b.md §4.1); the tools seal it and work out actor, addressed and view.
- **Logs:** ids, codes, gate reasons and counts only, never text, numbers, keys or URLs.
- **Not here yet:** catch-up after a gap, and a compose service. Until catch-up exists, a frame is lost when its insert fails (anything but a duplicate), when no policy has loaded yet, when the socket's buffer drops it, or while the socket is down.

## The process

`node harness/listener/main.js`. It logs JSON lines to stdout. Exit 0 on SIGINT/SIGTERM once the socket has stopped (a frame being handled is finished first); 1 on a config error, a failed start, a socket that ends by itself, or an uncaught error (its name only is printed). A second signal is left to Node's default and ends it at once.

Environment:
- `OTTIS_LISTEN_OPENWA_URL`: OpenWA, `http(s)://host[:port]`, no credentials, path or query (required).
- `OTTIS_LISTEN_OPENWA_SESSION`: the OpenWA session (default `ottis`).
- `OTTIS_LISTEN_OPENWA_KEY_FILE`: OpenWA's API key, checked at start and read again on every connect.
- `OTTIS_LISTEN_MONGO_URL`: `mongodb://host:port/?options`, no credentials; options only `directConnection`, `replicaSet`, `appName`, `connectTimeoutMS`, `serverSelectionTimeoutMS`, `socketTimeoutMS`.
- `OTTIS_LISTEN_MONGO_PASSWORD_FILE`: the `ottis_listen` password, read once at start. The user exists once `OTTIS_MONGO_LISTEN_PASSWORD` is set in `.env` and mongo-init runs again.
- `OTTIS_LISTEN_DB`: `ottis` (default) or `ottis_test`. Only `ottis_test` works before P4c.

**Before the next `docker compose up`,** `.env` needs the line `OTTIS_MONGO_LISTEN_PASSWORD=` (empty is fine): an unset variable stops Compose creating mongo-init, and mongot waits on it.

Tests: `tests/listener/` (offline: a fake database holding only the role's grant, a fake socket.io), and `tests/db/listen-role.test.js` for the role.
