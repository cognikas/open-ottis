# tools/: ottis-tools, the tools service

Policy as tools: relay, post (checks the route), ask-carlos, brief, catch-up, history, media download. Each tool checks the rules in code; judgment and tone stay with the model. The design is [docs/phase-2b.md](../docs/phase-2b.md).

TypeScript run directly by Node 24 (type stripping, no build step), on plain `node:http`. Its only dependencies are `ajv` and `mongodb`.

| File | What it does |
|---|---|
| `server.ts` | Start: config (the Mongo password and the audit key, or no start), Mongo as `ottis_tools`, policy, token gate, HTTP server. Stop on SIGTERM, SIGINT or a `shutdown` IPC message. `--import-check` only proves every module resolves (the image build). |
| `lifecycle.ts` | The clean stop: no new connections, idle ones closed, up to 10 s for calls in flight. |
| `app.ts` | The request order: guards, `/healthz`, route, declared size, token (kind, scope, rate), body, handler. Routes are a table of path patterns (`Route`), checked for duplicate names and overlaps. |
| `http.ts` | Exact Host allowlist (421), no Origin or Sec-Fetch (403), no cookies, `/tools/v1/` paths by `isApiPath`'s rules, and the capped readers (`readCapped`, `readJson`, `capStream`). |
| `tokens.ts` | Bearer, then `checkToolsToken` (auth/tokens.js) against the live Better Auth documents, with find only. Per-token rate counts in Mongo, use audited once a minute, refusal bursts, `token.loop-expiring`. |
| `call.ts` | `POST /tools/v1/call`: the named steps (envelope, event, schema, policy, handler), replays of a repeated call, the errors (docs/phase-2b.md §5.7), one audit entry per call (the input as a keyed hash). |
| `defs/` | The twelve tool definitions (frozen, in the order of docs/phase-2b.md §5.6), the served bytes and their ETag; the strict ajv validators, which also refuse hidden characters. |
| `policy.ts` | The policy, loaded at start and reloaded when `policy_meta` changes (10 s poll). Fail closed. |
| `openwa/` | The OpenWA adapter (docs/phase-2b.md §11): send text, file, forward; read messages, chats, media; health. Sends are never retried and never throw: `sent`, `failed` (nothing went out) or `unknown` (it may have). Modes by `OTTIS_OPENWA_MODE`: `fake` (in process, or behind HTTP at `OTTIS_OPENWA_FAKE_URL`), `shadow` (`ottis` database only: live reads, every send kept as a draft, docs/phase-3.md §4), `live` (`ottis` database only, and needs `ottistools_state.liveSendsApprovedAt`). `fake-server.ts` is the fake behind HTTP, for tests; it is not in the image. |
| `state.ts` | Reads `ottistools_state` (find only, fail closed): the live-sends approval and the Stop switch. |
| `events/` | The events: intake from the change stream, the event step of `/call` (live lease, seal, actor, caps), claims for act and end calls, the seal, and the loop endpoints (take, lease, model-call, done). A listener's message from Carlos is confirmed with OpenWA before his trust (`confirm.ts`, docs/phase-3.md §6): one OpenWA does not hold as stored, or that is stale, is refused as `unconfirmed`; while it cannot be read back it waits as `new`: no chat is asked for 30 s after OpenWA says it is not ready, and a chat whose read fails while OpenWA is ready waits 10 s alone. |
| `handlers/` | The model's tools: one handler per tool, plus the send engine and its recipient guard, the question matching and the expiries. |
| `session/` | The session API (ask-carlos, post, inbox, media), the inbox, the media store and the file sniffing. |
| `scheduler.ts` | One pass every 15 s: reminders, the daily brief, expiries. |
| `prompts/` | The fixed prompts of the summary calls. |
| `image/strip-shell.mjs` | The last build step of the image: removes the shell and busybox applets. |
| `audit.ts`, `alerts.ts`, `ratelimit.ts`, `errors.ts`, `config.ts` | The append-only audit (closed schemas, never text), alerts, rate windows, error shapes, configuration. |

```sh
pnpm typecheck                     # the panel and tools/ (tsconfig.json here)
node --test tests/tools/*.test.js  # offline: an in-process server and a fake database
pnpm test:db                       # tests/db/tools-service.test.js on ottis_test
docker compose --profile tools build ottis-tools   # (tools/Dockerfile)
```

Running it outside Docker needs `OTTIS_TOOLS_PORT`; it reads `.env` for the Mongo address, the `ottis_tools` password (`OTTIS_MONGO_TOOLS_PASSWORD`) and the audit key (`OTTIS_TOOLS_AUDIT_KEY`). In Docker they are the `mongo_tools_password` and `tools_audit_key` secrets. The compose service sits behind the `tools` profile and runs with the fake OpenWA unless `OTTIS_OPENWA_MODE` says otherwise (`fake` is the default; `shadow` sends nothing).
