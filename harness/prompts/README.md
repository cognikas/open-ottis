# harness/prompts/ (phase 3)

The system prompt of Ottis's loop: `buildSystemPrompt({ soul, directory })` in `system.js`.

- **Order:** the soul (who Ottis is; the caller passes it in, verbatim, and this folder never reads a file for it), then the rulebook, then the names-only directory.
- **Stable:** nothing per event goes here (the event is the user turn), so the model's cached prefix survives. Same inputs, same text.
- **Directory:** names of people, monitored groups and sessions, sorted. Never ids, numbers or emails; never anyone marked excluded.
- **Rulebook:** short on purpose (the local model is small). Every tool it names must exist in `tools/defs/`; a test checks it.
- The test-run stand-in stays in `scripts/lib/looptest/system.mjs`.
