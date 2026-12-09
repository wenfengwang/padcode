# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=26.13.1
ARG PNPM_VERSION=12.14.0

FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
ARG VITE_PADCODE_API_URL
RUN test -n "$VITE_PADCODE_API_URL" || { echo "--build-arg VITE_PADCODE_API_URL is required" >&2; exit 1; }
RUN npm install -g pnpm@${PNPM_VERSION}
ENV CI=1 \
  PNPM_HOME=/pnpm \
  VITE_PADCODE_API_URL=${VITE_PADCODE_API_URL}
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile \
  && pnpm --filter @t3tools/padcode-api deploy --prod --legacy --config.allow-unused-patches=true /api \
  && rm -rf /api/test /api/Dockerfile
RUN node_modules/.bin/vp run --filter @t3tools/web build \
  && test -f apps/web/dist/index.html \
  && find apps/web/dist -name '*.map' -delete \
  && mv apps/web/dist /api/web

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /api /api
ENV NODE_ENV=production \
  PORT=8080 \
  PADCODE_WEB_DIR=/api/web
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/api/src/main.ts"]
