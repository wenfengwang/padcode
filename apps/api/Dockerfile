# syntax=docker/dockerfile:1.7
# The Padcode API (apps/api), run with type stripping: `node src/main.ts`.
# Build from the repository root: docker build -f apps/api/Dockerfile .

ARG NODE_VERSION=26.13.1
ARG PNPM_VERSION=12.14.0

FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION}
ENV CI=1 \
  PNPM_HOME=/pnpm
WORKDIR /src
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile --filter @t3tools/padcode-api... \
  && pnpm --filter @t3tools/padcode-api deploy --prod --legacy --config.allow-unused-patches=true /api \
  && rm -rf /api/test /api/Dockerfile

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends tini \
  && rm -rf /var/lib/apt/lists/*
COPY --from=build /api /api
ENV NODE_ENV=production \
  PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "/api/src/main.ts"]
