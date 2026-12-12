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

## Smoke test

Creates a vector and a text index on `ottis_test.smoke_test` (as `ottis_migrate`, the only user with rights there), queries both, drops the collection:

```
docker compose run --rm --name ottis-test-smoke smoke
```

Passwords reach the containers as Docker secrets (`/run/secrets/*`), not environment variables. Networks: `db` (internal: mongo, mongot, mongo-init, smoke, panel), `edge` (mongo only, for the host port), `panel_edge` (panel only, for its host port), `wa` (OpenWA).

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
