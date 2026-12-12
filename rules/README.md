# rules/ (phase 1)

The rules engine. It loads rules and paths from the database and answers questions in code: does this message wake Ottis, which sessions get it, may session X send to chat Y, is it quiet hours, does this text need the owner's OK. Every answer says which rule decided it.

Spec: [docs/phase-1.md](../docs/phase-1.md) §2 to §6. Public API: `index.js`.

| File | What |
|---|---|
| `engine.js` | `decide(request, ruleset)`: conflict order (locked rules first), fail closed, trace, `{{path}}` reasons |
| `condition.js` | The condition language (`all`, `any`, `not`, leaves), regex limits, and the trace's redaction |
| `ruleset.js` | `validateRuleset(rules)` |
| `directory.js` | `buildDirectory(docs)`: lookups, active routes and grants at a time |
| `trust.js` | `resolveActor(identity, directory)`: trust from channel and identity |
| `gate.js` | `wakeRequest(input, directory, now)`, `deliverRequest` |
| `routing.js` | `findChat`, `routesBySession`, `checkDirectory`, the `plan*` functions, `relayRequest`, `sendRequest` |
| `facts.js` | Pieces shared by the request builders |
| `schemas.js` | The one ajv instance for `model/`; `validateDoc(entity, doc)` |
| `defaults/` | The default rules, one JSON file per action ([README](defaults/README.md)) |

Everything here is pure: no I/O, no clock (time is always an argument), no mutation of inputs.
