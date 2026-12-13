#!/bin/bash
# Entrypoint wrapper for the mongo service: creates the replica-set keyfile once (named volume), then hands over to the image's entrypoint.
set -euo pipefail

# Compose does not stop on an empty or missing secret; check the root password here.
pw_len=$(tr -d '\n' < /run/secrets/mongo_root_password 2>/dev/null | wc -c) || pw_len=0
if [[ "$pw_len" -lt 16 ]]; then
  echo "OTTIS_MONGO_ROOT_PASSWORD must be set in .env (at least 16 characters)" >&2
  exit 1
fi

KEYFILE=/data/configdb/keyfile

if [[ ! -s "$KEYFILE" ]]; then
  # 756 random bytes -> 1008 base64 characters (the limit is 1024); umask in a subshell.
  ( umask 077; head -c 756 /dev/urandom | base64 -w0 > "$KEYFILE.tmp" )
  if [[ "$(wc -c < "$KEYFILE.tmp")" -ne 1008 ]]; then
    echo "keyfile generation failed (unexpected size)" >&2
    exit 1
  fi
  mv "$KEYFILE.tmp" "$KEYFILE"
fi
chown mongodb:mongodb "$KEYFILE"
chmod 400 "$KEYFILE"

# mongod side of Community Search; mongot's gRPC has TLS disabled (matches mongot.yml).
exec docker-entrypoint.sh mongod \
  --replSet rs0 \
  --keyFile "$KEYFILE" \
  --bind_ip_all \
  --setParameter mongotHost=mongot:27028 \
  --setParameter searchIndexManagementHostAndPort=mongot:27028 \
  --setParameter skipAuthenticationToSearchIndexManagementServer=false \
  --setParameter useGrpcForSearch=true \
  --setParameter searchTLSMode=disabled
