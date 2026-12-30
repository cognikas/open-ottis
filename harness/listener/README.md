# harness/listener/ (phase 3)

Turns live OpenWA frames into events: the gate, then an insert, as the database user `ottis_listen` (docs/phase-3.md §5).

**On `ottis` and `ottis_test`.** An event's sender is taken as written, so before a message gets Carlos's trust the tools read it back from OpenWA by its key and compare it field by field (docs/phase-3.md §6); one they cannot confirm is refused (`unconfirmed`).

- `frames.js`: one socket.io frame to the message payload `waRawFromMessage` takes (`message.received` only, known fields only), or null.
- `admit.js`: the gate for one message (wake, then deliver) and the insert doc. Shared with `scripts/inject-event.mjs`, so the injector tests the same code. The doc comes from code constants and `raw` alone.
- `listener.js`: `createListener({frames, loadPolicy, sentKeys, state, insert, log})`. Frames in order; Ottis's own sends are skipped; one bad frame never stops it; a duplicate key (11000) is counted, any other failed insert is an error. `sentKeys(chat, keys)` answers which of the message's own and quoted keys Ottis sent; `state(chat, sender, at)` gets the event's time. Returns counters.
- `transport.js`: `createFrameSource({url, sessionId, apiKey, io, signal, log, maxBuffer})`, the OpenWA `/events` socket as the listener's frames. Capped backoff, re-subscribe, bounded buffer (drops the oldest, counted), gaps logged; catch-up is the `onGap` hook, not built. Tests: `tests/listener/transport.test.js`.
- `reads.js`: `createReads({db})`, the gate's inputs within `ottis_listen`'s grant: the policy (`db/load-policy.js`, read again every 30 s; a failed read keeps the last good one and is logged as stale every 10th try), Ottis's sent keys and the follow-up window, from the message's time, with the tools' own queries over the read-only views `listen_sent_actions` and `listen_events` (migration 0009); never the collections under them. `paused` is always false: while Ottis is stopped, events queue.
- `main.js`: the process. Joins the four above and inserts into `events`.
- **Writes:** only the fields of an inserted event (docs/phase-2b.md §4.1); the tools seal it and work out actor, addressed and view.
- **Logs:** ids, codes, gate reasons and counts only, never text, numbers, keys or URLs.
- **Not here yet:** catch-up after a gap. Until catch-up exists, a frame is lost when its insert fails (anything but a duplicate), when no policy has loaded yet, when the socket's buffer drops it, or while the socket is down.

## The process

`node harness/listener/main.js`. It logs JSON lines to stdout. Exit 0 on SIGINT/SIGTERM once the socket has stopped (a frame being handled is finished first); 1 on a config error, a failed start, a socket that ends by itself, or an uncaught error (its name only is printed). A second signal is left to Node's default and ends it at once.

Environment:
- `OTTIS_LISTEN_OPENWA_URL`: OpenWA, `http(s)://host[:port]`, no credentials, path or query (required).
- `OTTIS_LISTEN_OPENWA_SESSION`: the OpenWA session (default `ottis`).
- `OTTIS_LISTEN_OPENWA_KEY_FILE`: OpenWA's API key, checked at start and read again on every connect.
- `OTTIS_LISTEN_MONGO_URL`: `mongodb://host:port/?options`, no credentials; options only `directConnection`, `replicaSet`, `appName`, `connectTimeoutMS`, `serverSelectionTimeoutMS`, `socketTimeoutMS`.
- `OTTIS_LISTEN_MONGO_PASSWORD_FILE`: the `ottis_listen` password, read once at start. The user exists once `OTTIS_MONGO_LISTEN_PASSWORD` is set in `.env` and mongo-init runs again.
- `OTTIS_LISTEN_DB`: `ottis` (default) or `ottis_test`. Both need migration 0009 (the views) and mongo-init run again (the grants).

**Deploy order for the listener (docs/phase-3.md §6).** 1. The tools from P4c up first (they confirm a Carlos message with OpenWA before his trust). 2. `pnpm migrate` (migration 0009: the views the listener and the loop read). 3. `OTTIS_MONGO_LISTEN_PASSWORD` set in `.env`, then mongo-init run again (the user `ottis_listen`, and the views' grants to it and to the loop). 4. The listener. **Rollback** to tools without the confirm: first empty `OTTIS_MONGO_LISTEN_PASSWORD` and run mongo-init again (it takes the roles of `ottis_listen` away), and stop the listener.

**Before the next `docker compose up`,** `.env` needs the line `OTTIS_MONGO_LISTEN_PASSWORD=` (empty is fine): an unset variable stops Compose creating mongo-init, and mongot waits on it.

## In compose

`ottis-listener` (profile `run`) runs from the image `ottis-tools` builds. It is on two internal networks only, `db_listen` (mongo) and `wa_listen` (OpenWA), with the secrets `mongo_listen_password` and `openwa_listen_key` (`OTTIS_OPENWA_LISTEN_KEY` in `.env`: a key that cannot send, if OpenWA can make one). It publishes no port and has no healthcheck.

Tests: `tests/listener/` (offline: a fake database holding only the role's grant, a fake socket.io), and `tests/db/listen-role.test.js` for the role.
