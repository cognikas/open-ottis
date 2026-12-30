# scripts/

Command-line tools. Each reads `.env` at run time and never prints a password, key or address; each
file's header comment has its options.

| Script | Run as | What |
|---|---|---|
| `db-ping.mjs` | `pnpm db:ping` | Connects as the runtime user and pings the database |
| `migrate.mjs` | `pnpm migrate` | Applies pending migrations, syncs the validators, puts back the locked default rules (as `ottis_migrate`) |
| `seed.mjs` | `pnpm seed --manual <file>` | One-off import from the previous setup: a dry run, then `--write` (`seed/README.md`) |
| `test-db.mjs` | `pnpm test:db` | The integration tests, on the `ottis_test` database |
| `inject-event.mjs` | `node scripts/inject-event.mjs <messages.json>` | Puts fake WhatsApp messages through the real gate into `ottis_test` (its own user, `ottis_inject`) |
| `loop-2b.mjs` | `node scripts/loop-2b.mjs --dry-run` | The 2B scenarios through the loop core and the tools; `--live` needs the test stack and the box |
| `guard-staged.mjs` | the pre-commit hook | Refuses a commit that stages secrets, real ids or numbers, or local-only files |
| `fit-secret-model.mjs` | by hand, rarely | Refits the word model the secret guard uses to tell names from random strings |
| `podman-check.mjs` | `node scripts/podman-check.mjs`, on the Podman box | Checks the merged compose project of `docker-compose.podman.yml`: prints only true or false per check |

`lib/` holds what they share: `.env` reading (`env.mjs`), the privacy and secret patterns
(`privacy.mjs`, `secrets.mjs`), and the 2B loop test kit (`looptest/`).

Start, stop, backup and cutover scripts come with phases 3 and 4.
