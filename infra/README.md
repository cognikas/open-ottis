# infra/

What the compose stack runs (`docker-compose.yml`, values in `.env`, see `.env.example`):

| Service (container) | What | Host port |
| --- | --- | --- |
| `mongo` (`ottis-mongo`) | MongoDB 8.3, single-node replica set `rs0`, keyfile auth | 4781 -> 27017 |
| `mongo-init` (`ottis-mongo-init`) | One-shot: `rs.initiate`, creates users `ottis`, `ottis_migrate`, `ottis_panel` and `mongot` and their roles; safe to re-run | none |
| `mongot` (`ottis-mongot`) | MongoDB Community Search (`$search`, `$vectorSearch`) | none (gRPC 27028, health 8080 stay inside the compose network) |
| `openwa` (`ottis-openwa`) | New OpenWA instance | 4780 -> 2785 |
| `panel` (`ottis-panel`) | Ottis manager, the read-only web panel (`panel/`, `docs/phase-1-g.md`); connects as `ottis_panel` | 4784 -> 4784 |

Port block: 4780 OpenWA, 4781 Mongo, 4782 reserved (mongot health/metrics), 4783 reserved (harness, phase 3), 4784 panel. All bound to `OTTIS_BIND`.

Files: `mongo/start.sh` (keyfile + mongod flags), `mongo/init.js` (replica set and users), `mongot/mongot.yml` and `mongot/start.sh` (password file on tmpfs, then mongot).

## Start only the database side

```
docker compose up -d mongo mongot mongo-init
```

**Deploy order for the listener (docs/phase-3.md §6).** 1. The tools from P4c up first (they confirm a Carlos message with OpenWA before his trust). 2. `pnpm migrate` (migration 0009: the views the listener and the loop read). 3. `OTTIS_MONGO_LISTEN_PASSWORD` set in `.env`, then mongo-init run again (the user `ottis_listen`, and the views' grants to it and to the loop). 4. The listener. **Rollback** to tools without the confirm: first empty `OTTIS_MONGO_LISTEN_PASSWORD` and run mongo-init again (it takes the roles of `ottis_listen` away), and stop the listener. On the Podman box a lasting stop is `docker compose rm -sf <service>`: `restart: always` containers come back at boot through `podman-restart.service`, stopped or not.

## Smoke test

Creates a vector and a text index on `ottis_test.smoke_test` (as `ottis_migrate`, the only user with rights there), queries both, drops the collection:

```
docker compose run --rm --name ottis-test-smoke smoke
```

Passwords reach the containers as Docker secrets (`/run/secrets/*`), not environment variables. Networks: `db` (internal: mongo, mongot, mongo-init, smoke, panel), `edge` (mongo only, for the host port), `panel_edge` (panel only, for its host port), `wa` (OpenWA and the tools), `tools` (internal: tools and loop), `tools_edge` (tools), `db_listen` and `wa_listen` (internal: the listener with mongo, and with OpenWA), `db_loop` (internal: the loop with mongo), `loop_edge` (the loop's way to the box).

## Rootless Podman (the box host)

`docker-compose.podman.yml` layers on `docker-compose.yml` where `docker` is rootless Podman (podman-docker) with docker-compose 2.24.4 or later. `.env` there sets `COMPOSE_FILE=docker-compose.yml:docker-compose.podman.yml` and `OTTIS_RELAY_TARGET` (`.env.example`), so the commands here stay the same. Under Docker it is not used.

- Images: the local ones are named `localhost/<name>:latest`.
- Restarts: `restart: always`, what `podman-restart.service` starts at boot. The box needs `loginctl enable-linger` for its user and `systemctl --user enable podman-restart.service` (details in the runbook).
- The loop joins only internal networks and reaches the box through `ottis-box-relay` (profile `run`, `harness/relay/`). On `loop_box` (internal, `172.30.2.0/24`: the loop and the relay) both have fixed addresses, the relay `.10` and the loop `.11`, outside the `ip_range` Podman hands out (`172.30.2.64/26`). The relay listens on its address only, serves the loop's address only (`OTTIS_RELAY_ALLOW_FROM`), goes out through `relay_edge`, and forwards TCP to `OTTIS_RELAY_TARGET` only: a plain-http model server on this host or over Tailscale, with both host names pinned to the host gateway. A TLS-only or LAN server cannot be used through it.
- `loop_edge` is joined by no service, and is made internal too.
- `node scripts/podman-check.mjs` checks the merged project (true or false per check, never a value).

## The panel

```
docker compose build panel
docker compose up -d panel          # needs mongo healthy and mongo-init run once
pnpm panel:bootstrap                # first superadmin, interactive (refuses if one exists)
node tests/panel/smoke.mjs          # headers, redirects, Host/Origin refusals, WebSocket refusals
```

Open http://ottis-panel.localhost:4784 (the only name the panel answers to; browsers resolve `*.localhost` themselves, no hosts-file entry; `localhost` and `127.0.0.1` get 421). Plain HTTP: keep `OTTIS_BIND=127.0.0.1`; TLS before any remote access. Development without Docker: `pnpm panel:dev` (reads the Mongo address and the two panel secrets from `.env`).

## Connecting from the host

The replica-set member is advertised as `mongo:27017`, which resolves only inside the compose network, so host clients must use `directConnection=true`:

```
mongodb://ottis:<password>@127.0.0.1:4781/ottis?authSource=admin&directConnection=true
```

## Never `docker compose down -v`

It deletes the database, the replica-set keyfile and the OpenWA login.
