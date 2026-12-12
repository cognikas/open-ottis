# seed/

One-off importer that fills the database from the previous listener's config file and route map, and the grants and open relays kept in memory notes. Re-runnable; it reports what it would change before writing (docs/phase-1.md §8).

```sh
pnpm seed --config <file> --routes <file>            # dry run: compare with the database (runtime user, find only), write data/seed-plan.local.md
pnpm seed --config <file> --routes <file> --write    # only when nothing blocks: one transaction (db/policy-write.js, as ottis_policy), then load the policy
```

Options: `--config` and `--routes` (required: the previous listener's config file and route map), `--manual`, `--out` (defaults: `seed/manual.local.json`, `data/seed-plan.local.md`). `--out` must be inside the repo and git-ignored.

When the seed is unsure it takes the more restrictive reading, and anything that could widen access is a *blocking* warning. `--write` refuses while one exists (`BLOCKING_CODES` in `plan.js`) or when `writeBlockers` in `checks.js` says so.

- `plan.js`: `planSeed(sources, {defaults, now?}) -> {docs, warnings, provenance}`. Pure: the same sources give the same documents on any day.
- `manual.local.json` (git-ignored): what only the memory notes know, and the owner's decisions. Its shape is in `tests/fixtures/seed/manual.json`; every entry names its `source` note.
- `checks.js`: schema validation, a state through the ruleset, directory and loader checks, the decide spot checks, and `writeBlockers`.
- `diff.js`: comparison with the stored documents and the writes. Grants, routes and relays are insert-only; other collections update only the fields the seed owns (`SEED_OWNED`); runtime fields (`RUNTIME_FIELDS`) are set on insert only; stale documents are reported, never deleted; `wideningPaths` flags an update that could widen access.
- The write is `db/policy-write.js`, shared with the panel's apply of an approved proposal. `--write` connects as `ottis_policy` (`OTTIS_MONGO_POLICY_PASSWORD` in `.env`); a dry run connects as the runtime user `ottis`.
- `report.js` and `mask.js`: the plan file, with WhatsApp ids and numbers cut to their last 4 digits.

Locked default rules belong to `pnpm migrate`; the seed writes only unlocked ones. Excluded people are stored with WhatsApp ids only and never named. The terminal shows counts and warning codes only; ids and details go to the local plan file.
