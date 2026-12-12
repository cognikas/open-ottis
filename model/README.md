# model/ (phase 1)

The data model, as JSON Schemas (draft 2020-12, ajv). These files are the single source of truth: the app validates every write with ajv, and the Mongo validators are generated from them (see [docs/phase-1.md](../docs/phase-1.md), sections 1 and 7). Ids are `urn:ottis:model:<name>`.

| Schema | What | Collection |
|---|---|---|
| `common.schema.json` | Shared ids, enums (trust levels, verdicts, actions, grant kinds), obligations, the rule condition language | none |
| `chat.schema.json` | A WhatsApp group, or a DM with one number of a person, with its monitoring flags | `chats` |
| `person.schema.json` | Carlos, contacts, members; trust level; excluded people as waIds only | `persons` |
| `session.schema.json` | Claude sessions and other agents Ottis relays for | `sessions` |
| `route.schema.json` | Chat ↔ session path: in, out or both, backed by a grant | `routes` |
| `rule.schema.json` | One policy rule: action, priority, condition, effect, reason | `rules` |
| `grant.schema.json` | A permission in the giver's own words: when, where, for what, until when | `grants` |
| `relay.schema.json` | An open item: a reply awaited, or a held send or relay | `relays` |
| `settings.schema.json` | Harness parameters that are not verdicts | `settings` |
| `request.schema.json` | Engine input: actor (with trust), action, target, facts | not stored |
| `decision.schema.json` | Engine output: verdict, rule, reason, obligations, trace | not stored |

Use only the keywords listed in `tests/model/schemas.test.js` (`ALLOWED_KEYWORDS`), so that every schema still converts to Mongo `$jsonSchema`. Fixtures live in `tests/fixtures/model/<entity>/` (`valid-*.json`, `invalid-*.json`). They use fake data only, and a test enforces it.
