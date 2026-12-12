# syntax=docker/dockerfile:1
# Ottis manager, the panel (docs/phase-1-g.md §9). Build context: the repo root.
#
#   docker compose build panel
#
# Stages: deps -> build (typecheck + next build) -> prod-deps -> runtime (non-root, no package
# managers, no source maps). Install scripts never run (--ignore-scripts).

# Base image pinned by digest in .env (OTTIS_NODE_IMAGE); no default: a missing one fails.
ARG OTTIS_NODE_IMAGE

# pnpm comes from package.json's packageManager (version + sha512; corepack fails on a mismatch).
FROM ${OTTIS_NODE_IMAGE} AS base
ENV NEXT_TELEMETRY_DISABLED=1 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COREPACK_ENABLE_STRICT=1 \
    HUSKY=0 \
    CI=true
RUN corepack enable pnpm
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY panel/package.json panel/
RUN corepack install && pnpm install --frozen-lockfile --ignore-scripts

FROM deps AS build
COPY auth auth
COPY http http
COPY rules rules
COPY model model
COPY db db
COPY seed seed
COPY policy policy
COPY scripts/lib scripts/lib
COPY panel panel
# The panel's port only seeds the build's defaults; server.ts applies the run-time port.
ARG OTTIS_PANEL_PORT=4784
ENV OTTIS_PANEL_PORT=${OTTIS_PANEL_PORT}
RUN pnpm --filter ottis-panel typecheck \
 && pnpm --filter ottis-panel build \
 && rm -rf panel/.next/cache panel/.next/types panel/.next/diagnostics \
 && test -z "$(find panel/.next/static -name '*.map' -print -quit)" \
 && find panel/.next -name '*.map' -delete

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY panel/package.json panel/
RUN corepack install && pnpm install --frozen-lockfile --prod --ignore-scripts

FROM ${OTTIS_NODE_IMAGE} AS runtime
# No package managers at run time; nothing the run user owns or writes except /tmp and .next/cache
# (tmpfs in compose) instead of read_only (docs/phase-1-g.md §9).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* \
 && chown root:root /home/node && chmod 0555 /home/node \
 && find / -xdev -type d -perm -0002 ! -path /tmp -exec chmod o-w {} + \
 && mkdir -p /app/panel/.next/cache
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    OTTIS_PANEL_LISTEN=0.0.0.0
COPY --from=prod-deps /app/node_modules node_modules
COPY --from=prod-deps /app/panel/node_modules panel/node_modules
COPY --from=build /app/package.json ./
# The token core (shared with the tools service): format, hash, kinds, scopes, verification.
COPY --from=build /app/auth auth
# The HTTP guards (Host allowlist, API paths, body cap, security headers), shared with the tools.
COPY --from=build /app/http http
COPY --from=build /app/rules rules
COPY --from=build /app/model model
COPY --from=build /app/db/collections.js /app/db/load-policy.js /app/db/policy-write.js /app/db/panel-collections.json /app/db/tools-collections.json db/
# The proposal checks reuse the seed's pure checks and diff (no disk, no network).
COPY --from=build /app/seed seed
COPY --from=build /app/policy policy
COPY --from=build /app/scripts/lib scripts/lib
COPY --from=build /app/panel/package.json /app/panel/server.ts panel/
COPY --from=build /app/panel/lib panel/lib
COPY --from=build /app/panel/scripts panel/scripts
COPY --from=build /app/panel/.next panel/.next
# Everything the server imports resolves here, and every external the build links to exists.
# Then: nothing the user node could write, by owner, by group or by everyone (except /tmp).
RUN cd panel && node server.ts --import-check \
 && test -z "$(find .next/node_modules -type l ! -exec test -e {} \; -print)" \
 && test -z "$(find / -xdev ! -type l \( -user node -o \( -group node -perm -0020 \) -o -perm -0002 \) ! -path /tmp -print)"
WORKDIR /app/panel
USER node
# The port comes from OTTIS_PANEL_PORT (compose); the health check reveals nothing (/healthz).
CMD ["node", "server.ts"]
