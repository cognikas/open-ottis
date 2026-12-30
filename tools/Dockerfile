# syntax=docker/dockerfile:1
# ottis-tools, the tools service (docs/phase-2b.md §2); the listener, the loop and the box relay run from the
# same image with their own command (docs/phase-3.md §7). Build context: the repo root.
#   docker compose build ottis-tools
# Stages: prod-deps (frozen install of production deps only) -> runtime (non-root, no package managers, no compiler, no shell).
# Install scripts never run (--ignore-scripts).

# The base image, pinned by digest in .env (OTTIS_NODE_IMAGE); no default: a missing one fails.
ARG OTTIS_NODE_IMAGE

# pnpm comes from package.json's packageManager, pinned by version and sha512: corepack fails the build on a mismatch.
FROM ${OTTIS_NODE_IMAGE} AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_ENABLE_STRICT=1 \
    HUSKY=0 \
    CI=true
RUN corepack enable pnpm
WORKDIR /app

# Every workspace manifest is copied so the frozen lockfile check sees the whole workspace; the filter installs the root package alone.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY panel/package.json panel/
RUN corepack install && pnpm install --frozen-lockfile --prod --ignore-scripts --filter ottis --fail-if-no-match

FROM ${OTTIS_NODE_IMAGE} AS runtime
# No package managers at run time. The root filesystem is read-only for the service user; nothing is world-writable except /tmp
# (noexec tmpfs in compose) and /data/media (relayed media, owned by node, 0700; the ottis-tools-media volume takes its owner and mode from here).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && chown root:root /home/node && chmod 0555 /home/node \
 && find / -xdev -type d -perm -0002 ! -path /tmp -exec chmod o-w {} + \
 && mkdir -p /data/media && chown node:node /data/media && chmod 0700 /data/media
WORKDIR /app
ENV NODE_ENV=production \
    OTTIS_TOOLS_LISTEN=0.0.0.0
COPY --from=prod-deps /app/node_modules node_modules
COPY package.json ./
# The core the service imports (token core, rules engine and model, collection lists, hidden-character check, .env reader, shared HTTP guards); then the service itself.
COPY auth auth
COPY rules rules
COPY model model
COPY db/collections.js db/load-policy.js db/panel-collections.json db/tools-collections.json db/
COPY seed seed
COPY policy policy
COPY scripts/lib scripts/lib
COPY http http
COPY tools/*.ts tools/
COPY tools/defs tools/defs
# The OpenWA adapter and the fake in process (fake mode); not the fake's HTTP server, a test double.
COPY tools/openwa/index.ts tools/openwa/types.ts tools/openwa/client.ts tools/openwa/fake.ts tools/openwa/
# Events: intake, the event step of /call and the loop's endpoints.
COPY tools/events tools/events
# The model tools' handlers.
COPY tools/handlers tools/handlers
# The session API, its inbox and the media store.
COPY tools/session tools/session
# The fixed summary prompts, and the box client the summaries call (not its test hooks).
COPY tools/prompts tools/prompts
COPY harness/box/index.js harness/box/client.js harness/box/config.js harness/box/settings.js harness/box/state.js harness/box/transport.js harness/box/
# The listener, the loop, and the box relay (docker-compose.podman.yml).
COPY harness/listener/*.js harness/listener/
COPY harness/loop/*.js harness/loop/
COPY harness/relay/*.js harness/relay/
COPY harness/prompts/*.js harness/prompts/
COPY tools/image/strip-shell.mjs /usr/local/lib/ottis-strip-shell.mjs
# Everything the server, the listener, the loop and the relay import resolves here. Then: nothing the user
# node could write, by owner, by group or by everyone (except /tmp and /data/media).
RUN node tools/server.ts --import-check \
 && node --input-type=module -e "await import('./harness/listener/main.js'); await import('./harness/loop/main.js'); await import('./harness/relay/main.js'); await import('./harness/box/index.js'); await import('mongodb')" \
 && test -z "$(find / -xdev ! -type l \( -user node -o \( -group node -perm -0020 \) -o -perm -0002 \) ! -path /tmp ! -path /data/media -print)"
# Last: no shell. Exec form, run by node; the script fails the build if a shell or an applet is left, then deletes itself.
RUN ["node", "/usr/local/lib/ottis-strip-shell.mjs"]
# Reset the base image's ENTRYPOINT (a shell script) so the CMD, and a compose `command`, runs node directly.
ENTRYPOINT []
USER node
# The port comes from OTTIS_TOOLS_PORT (compose); the health check reveals nothing (/healthz).
CMD ["node", "tools/server.ts"]
