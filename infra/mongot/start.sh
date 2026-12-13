#!/bin/bash
# Entrypoint wrapper for the mongot service: copies the sync password (Docker secret) to a mode-400 tmpfs file, then starts mongot.
set -euo pipefail

SECRET=/run/secrets/mongot_password
PWFILE=/run/mongot-secrets/passwordFile

# Compose does not stop on an empty or missing secret; check it here.
pw_len=$(tr -d '\n' < "$SECRET" 2>/dev/null | wc -c) || pw_len=0
if [[ "$pw_len" -lt 16 ]]; then
  echo "OTTIS_MONGOT_PASSWORD must be set in .env (at least 16 characters)" >&2
  exit 1
fi

# mongot rejects a trailing newline.
( umask 077; printf '%s' "$(cat "$SECRET")" > "$PWFILE" )
chmod 400 "$PWFILE"

# Same command as the image's own entrypoint.
exec /mongot-on-prem/mongot --config /ottis-infra/mongot.yml
