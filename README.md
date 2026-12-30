# Ottis

Ottis is a personal WhatsApp assistant that runs on its owner's own machines. It reads the chats
it is allowed to read, wakes only for what its policy says, answers and relays messages within
rules that are enforced in code, and asks its owner (Carlos) when it is unsure. The model that
drives it runs on a local machine (llama.cpp), not in the cloud.

**Status:** a personal project in progress, published as it is.

- **Built and tested (phases 1 to 2B):** the data model, the rules engine, the manager panel, and
  the tools service. The tools service runs in `fake` mode only, so nothing reaches WhatsApp yet.
- **Next (phase 3):** the loop on the local model, in shadow mode on live events.
- **Not packaged for others:** names, defaults and some rules assume one owner, so it does not yet
  set up as anyone else's assistant.

## How it works

```
WhatsApp <-> OpenWA (bridge) --> gate (rules engine) --> events (MongoDB)
                                                              |
                         local model box <-- loop (harness/loop/)
                                                              | tool calls
Claude Code sessions --> session API -->  ottis-tools (policy checked in code, audited) --> OpenWA
owner --> panel (ottis-panel): policy, proposals, approvals, tokens, alerts, Stop switch
```

1. **OpenWA** is the WhatsApp bridge: the assistant's own number, linked as a device.
2. **The gate** (`rules/gate.js`) asks the rules engine whether each incoming message wakes Ottis.
   Messages that do become events in MongoDB. In phase 3 the listener feeds it; for now, tests
   inject fake messages (`scripts/inject-event.mjs`).
3. **The loop** (`harness/loop/`) takes an event and calls the local model with the tool
   definitions. The model decides what to do. It never claims who it is acting for: it passes the
   event's id, and the tools work out the actor.
4. **ottis-tools** checks every tool call against the policy in code before acting. The checks
   cover who may reach whom, routes, grants, quiet hours, rate limits and approvals. Only then
   does it send, relay, read history, or ask the owner. Each call is audited (inputs as keyed
   hashes, never chat text).
5. **The panel** is where the owner manages Ottis:
   - views of the chats, people, routes, rules and grants;
   - policy changes as proposals, which a superadmin approves with a fresh TOTP code;
   - approvals of held tool calls;
   - API tokens and alerts;
   - the Stop switch.
6. **Claude Code sessions** are clients too. With a token, a session can ask the owner, or post
   and relay through the session API, within the same policy.

Principles:

- Policy is data: JSON Schemas for the model, rules stored in MongoDB.
- The engine fails closed, and every decision names the rule that made it.
- Secrets reach the containers as Docker secrets and are read at each call.
- Nothing in this repository is real data: every name, id and number in tests and fixtures is
  fake, and a privacy guard checks each commit.

## What is where

| Folder | What |
|---|---|
| `model/` | JSON Schemas (chats, people, sessions, routes, rules, grants, relays, settings); the Mongo validators are generated from them |
| `rules/` | The rules engine: `decide(request)` with the rule that decided it; the gate and routing; locked default rules in `rules/defaults/` |
| `db/` | Collections, migrations, the policy loader, and the one guarded policy writer |
| `auth/`, `http/`, `policy/` | Token scopes, HTTP guards, and proposal checks shared by the panel and the tools |
| `panel/` | The Ottis manager: Next.js, Better Auth with two-factor, a WebSocket for alerts |
| `tools/` | `ottis-tools`, the tools service: TypeScript run directly by Node 24, on `node:http` |
| `harness/` | The client for the local model box, and the loop core |
| `seed/` | A one-off importer from the owner's previous setup |
| `infra/` | MongoDB and mongot start scripts and configuration |
| `scripts/` | Migrate, seed, ping, test runners, the test injector, the 2B loop run, the commit guard |
| `tests/` | The offline suite, and integration tests on the `ottis_test` database |

Each folder with more to say has its own README.

## Requirements

- Node.js 24 or later. The tools service runs TypeScript through Node's type stripping, so it
  has no build step.
- pnpm 12. The exact version is pinned in `package.json` (`packageManager`), and
  `corepack enable` picks it up.
- Docker with Compose v2, or rootless Podman with docker-compose 2.24.4 or later and the Podman
  override (`docker-compose.podman.yml`, see `infra/README.md`).
- For WhatsApp: a phone number to link to OpenWA as a device.
- From phase 3, a local model server with an Anthropic-style `POST /v1/messages` (llama.cpp),
  reached over the LAN or Tailscale.

## Setup

1. **Configuration.** Copy `.env.example` to `.env` and fill it in. The comments in the file
   explain each line. In short:
   - the ports and image tags already have values;
   - every password needs a value: at least 16 characters, each one different (for example
     `openssl rand -base64 24`);
   - `OTTIS_PANEL_AUTH_SECRET` and `OTTIS_TOOLS_AUDIT_KEY` take random bytes, made with the
     commands shown in the file;
   - `OTTIS_BOX_KEY_FILE` must hold the model server's key file as an absolute path. Every
     `docker compose` command stops while it is unset or empty.

   `.env` is git-ignored: never commit it.
2. **Dependencies.**
   ```sh
   pnpm install
   ```
   The install refuses package versions less than 2 days old, and blocks dependency build
   scripts unless they are allowed. It also installs the git hooks.
3. **The database side.**
   ```sh
   docker compose up -d mongo mongot mongo-init
   pnpm db:ping
   pnpm migrate
   ```
   `mongo-init` creates the replica set and the users. `migrate` creates the collections, indexes,
   validators and locked default rules.
4. **OpenWA.** Run `docker compose up -d openwa`. Then link the number with the QR code on the
   dashboard at `http://localhost:<OTTIS_OPENWA_PORT>`.
5. **The panel.**
   ```sh
   docker compose build panel
   docker compose up -d panel
   pnpm panel:bootstrap            # the first superadmin, interactive
   ```
   - Sign in at `http://ottis-panel.localhost:<OTTIS_PANEL_PORT>`; that is the only host name the
     panel answers to. Two-factor is set up at the first sign-in.
   - Then run `pnpm panel:bootstrap --carlos` in a terminal. It marks that superadmin as the
     owner's user, and it needs two-factor already on. Until it has run, the talk, approvals and
     Stop pages refuse everyone.
   - Lost authenticator: `pnpm panel:bootstrap --carlos-reset`.
6. **The policy.** `pnpm seed --manual <file>` imports from the previous setup: a dry run first,
   then `--write`. The manual file's shape is in `tests/fixtures/seed/manual.json`, and
   `seed/README.md` has the details.
7. **The tools service** (optional for now; fake mode only):
   ```sh
   docker compose --profile tools build ottis-tools
   docker compose --profile tools up -d ottis-tools
   ```

`SOUL.md` describes who the assistant is, and each setup writes its own from `SOUL.example.md`.
It is git-ignored, and only the assistant's own startup prompt reads it (phase 3).

### Compose profiles

| Profile | Services |
|---|---|
| (none) | `mongo`, `mongo-init`, `mongot`, `openwa`, `panel` |
| `tools` | `ottis-tools` |
| `run` | `ottis-listener`, `ottis-loop` (phase 3; both run from the image `ottis-tools` builds); with the Podman override also `ottis-box-relay`, the loop's way to the box |
| `test-loop` | `ottis-test-openwa-fake`, `ottis-test-tools`: the tools against a fake WhatsApp, on `ottis_test` |
| `test` | `smoke`: a search-index smoke test |

All ports bind to `OTTIS_BIND` (`127.0.0.1` by default), in one block from 4780.

> **Never run `docker compose down -v`.** It deletes the database, the replica-set key and the
> OpenWA login.

## Tests

| Command | Needs | What it checks |
|---|---|---|
| `pnpm test` | `pnpm install` only | The offline suite, about 1,500 tests, with fakes for OpenWA, the local model box and the database. Two tests that compare the tool definitions with the private design notes skip when the notes are absent. |
| `pnpm lint` | | ESLint, zero warnings allowed |
| `pnpm typecheck` | | TypeScript for the panel and `tools/` |
| `pnpm test:db` | the database side, `.env` | Integration tests on the `ottis_test` database |
| `node scripts/loop-2b.mjs --dry-run` | the database side, `.env` | The 2B scenarios through the loop core and the tools, with a scripted model |
| `node tests/panel/smoke.mjs` | the panel running | Headers, redirects, and the panel's refusals: wrong Host, Origin or WebSocket requests |
| `docker compose run --rm --name ottis-test-smoke smoke` | the database side | Vector and text search on a scratch collection |

The git hooks:

- **pre-commit:** checks what is being committed for secrets, real WhatsApp ids, phone numbers and
  local-only files, then runs ESLint on the staged sources.
- **pre-push:** runs `pnpm test`.

## Design notes

The design notes are kept privately, outside this repository. Code comments cite them as
`docs/<file>`, section n:

| Note | What it covers |
|---|---|
| `docs/phase-1.md` | The data model, rules as data, the engine, Mongo, the seed |
| `docs/phase-1-g.md` | The manager panel: threat model, roles, tokens, audit, alerts |
| `docs/phase-2.md` | The manager's API, proposals and approvals, and the outline of the tools |
| `docs/phase-2b.md` | The tools service, the session API, the box client, the 2B test loop |
| `docs/box-spike.md` | Tool calling on the local model: results, quirks, constraints |

## Privacy and secrets

- **Never committed:** `.env`, key files, chat text, client documents, real WhatsApp ids or
  phone numbers. The pre-commit guard and `tests/privacy.test.js` check for them.
- **Excluded people** (those who asked not to be monitored) are stored by WhatsApp id only, and
  never named in code, data, tests or docs.

## Licence

MIT: see [LICENSE](LICENSE).
