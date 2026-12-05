# syntax=docker/dockerfile:1.7
# Padcode: the router (Login with Paddock, apps/router) in front of one T3 Code server + web
# client per signed-in user. See deploy/README.md.

ARG NODE_VERSION=26.13.1
ARG PNPM_VERSION=12.14.0
ARG LITESTREAM_VERSION=0.5.19

# ---------------------------------------------------------------------------------------------
# Build: install the workspace, build apps/web and apps/server (dist/ with dist/client),
# and stage the runtime-external node_modules the bundle loads from disk.
FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential python3 git \
  && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@${PNPM_VERSION}
ENV CI=1 \
  PNPM_HOME=/pnpm \
  T3CODE_TELEMETRY_CHANNEL=dev
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile
RUN node_modules/.bin/vp run --filter t3 build \
  && test -f apps/server/dist/bin.mjs \
  && test -f apps/server/dist/client/index.html \
  && find apps/server/dist -name '*.map' -delete
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  node deploy/stage-runtime.ts /runtime \
  && cd /runtime \
  && pnpm install --prod \
  && rm -rf package.json pnpm-workspace.yaml pnpm-lock.yaml patches node_modules/.pnpm node_modules/.bin \
  && rm -rf node_modules/node-pty/prebuilds/darwin-* node_modules/node-pty/prebuilds/win32-* \
  && mv /src/apps/server/dist /runtime/dist
# The router: plain Node (run with type stripping) and its one dependency, pg.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm --filter @t3tools/padcode-router deploy --prod --legacy --config.allow-unused-patches=true /router \
  && rm -rf /router/test

# ---------------------------------------------------------------------------------------------
# Runtime: node + git + litestream + rsync. The router starts `t3 serve` per user and runs
# litestream beside each one. It runs as root to give every user's server its own uid.
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ARG LITESTREAM_VERSION
RUN apt-get update \
  && apt-get install -y --no-install-recommends git rsync ca-certificates curl tini \
  && curl -fsSL -o /tmp/litestream.deb \
    "https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}/litestream-${LITESTREAM_VERSION}-linux-x86_64.deb" \
  && dpkg -i /tmp/litestream.deb \
  && rm -f /tmp/litestream.deb \
  && apt-get purge -y curl && apt-get autoremove -y \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /runtime /app
COPY --from=build /router /app/router
# The managed policy a router-managed T3 server requires (apps/server/src/paddock/routerMode.ts).
COPY apps/server/src/paddock/routerPolicy.json /etc/t3code/policy.json
# The single-server Cloud Run entrypoint, kept for `--command /app/entrypoint.sh`.
COPY deploy/litestream.yml /etc/litestream.yml
COPY deploy/entrypoint.sh /app/entrypoint.sh
ENV NODE_ENV=production \
  T3CODE_HOME=/data/t3 \
  T3CODE_HOST=0.0.0.0 \
  T3CODE_PORT=8080 \
  T3CODE_MODE=web \
  T3CODE_NO_BROWSER=1 \
  T3CODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD=false \
  PERSIST_DIR=/data/persist \
  PORT=8080 \
  PADCODE_DATA_DIR=/data \
  PADCODE_T3_BIN=/app/dist/bin.mjs
RUN mkdir -p /data/t3 /data/persist /workspace
WORKDIR /workspace
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/app/router/src/main.ts"]
