# harness/ (phases 2–3)

Ottis's own loop on the local model box.

- `box/`: the client for the local model box (phase 2), shared by the tools, triage and the loop.
- `listener/`: live OpenWA frames through the gate into events; its process is `listener/main.js` ([README](listener/README.md)).
- `triage/`: rules, then embeddings, then the local model for the uncertain middle.
- `loop/`: the main loop. It takes events and calls the box's `/v1/messages` with the tools ([README](loop/README.md)).
- `relay/`: under rootless Podman (`docker-compose.podman.yml`), the loop's only way to the box: a TCP forwarder to one fixed `host:port` on this host or over Tailscale, `OTTIS_RELAY_TARGET`.
- `prompts/`: the rulebook that stays with the model (tone, judgment).
