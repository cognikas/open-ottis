# Default rules

One file per action, each an array of rule documents (`model/rule.schema.json`; see docs/phase-1.md §5 and §6). Every action ends in a priority-0 catch-all. `defaultRules()` in `rules/index.js` returns them.

## Floor rules fail closed

A deny or locked rule tests the safe side of its fact, so a missing fact still matches: `actor.excluded ne false`, `content.hasSecrets ne false`, `context.ottisRunning ne true`, `context.paused ne false`, `target.session.online ne true`, `context.carlosActiveInSession ne false`, and quiet hours also hold when `context.localHour` is missing. The request schema requires these facts for their action as well, so a builder that forgets one is refused (`engine:invalid-request`) before any rule runs.

## Placeholders the seed overrides

| Rule | Field | Default here | Seed value from |
|---|---|---|---|
| `rule:wake.named` | `when.any[]` leaves (`message.text matches`, flags `i`) | one leaf, `\bottis\b` | `config-ottis.json` addressPatterns, one leaf per pattern |
| `rule:wake.stale` | `when.value` (seconds) | `300` | `config-ottis.json` maxAgeSec |
| `rule:send.quiet-hours` | `context.localHour` bounds and `obligations[0].until` | `gte 22`, `lt 8`, `08:00` | the seed's global rules |
| `rule:send.ottis-answers` | `actor.id` value | `session:ottis` | `settings.ottis.sessionId` |
| every rule | `createdAt`, `updatedAt` | `2026-12-05T00:00:00.000Z` | time of the seed run |

## Not in the defaults

| Rule | Why | Created by |
|---|---|---|
| `rule:relay.<chat slug>.<session slug>.filter` (600, deny, `request-incomplete`) | One per route that has conditions (required mention, wording, allowed requesters); they are not kept in code | the seed, with the owner |
