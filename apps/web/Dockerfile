FROM node:24-trixie AS base

RUN npm install --global pnpm@12.4.2

WORKDIR /app

FROM base AS deps

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/api/package.json packages/api/package.json
COPY packages/auth/package.json packages/auth/package.json
COPY packages/config/package.json packages/config/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/kubernetes/package.json packages/kubernetes/package.json
COPY packages/s3/package.json packages/s3/package.json
COPY packages/uncloud/package.json packages/uncloud/package.json
COPY packages/workflows/package.json packages/workflows/package.json
COPY patches ./patches

RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
  pnpm fetch --store-dir /pnpm/store

FROM deps AS build

COPY . .

# Shown in the sidebar footer. Without APP_VERSION this is a "-dev" build.
ARG GIT_COMMIT
ARG APP_VERSION

RUN --mount=type=secret,id=web_env,target=/app/apps/web/.env.local,required=false \
  --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
  export NODE_ENV=production APP_SECRET=build-only-secret-that-is-not-used-at-runtime APP_URL=http://localhost:3001 DATABASE_URL=postgresql://build:build@localhost:5432/build \
  && pnpm install --prod=false --offline --frozen-lockfile --store-dir /pnpm/store \
  && pnpm --filter @clowder/clowder build \
  && pnpm deploy --filter @clowder/clowder --prod /app/runtime --legacy

# The Uncloud CLI that ProvisionCluster uses to create clusters over SSH. Keep the version in sync
# with github.com/psviderski/uncloud in apps/sidecar/go.mod, and the hashes with its checksums.txt.
FROM alpine:3.23.3 AS uc

ARG TARGETARCH
ARG UNCLOUD_VERSION=0.22.0
ARG UC_SHA256_amd64=6b75557db63a7c6e43701bc8d6a74d4cc3a1dca48c82bb1f08f4b9809345c816
ARG UC_SHA256_arm64=99927c93807029a8cf7104405808f9dca0c428c0edbf6ab9f25254c9475b5ff2

# `--build-arg UNCLOUD_VERSION=nightly` bundles the latest nightly instead. Add `--no-cache-filter uc`
# to pick up a newer one.
# shortcut: nightlies are replaced in place, so they're checked against their own checksums.txt, which
# only catches a broken download. Pin a release for anything published.
RUN apk --no-cache add curl \
  && file="uc_linux_${TARGETARCH}.tar.gz" \
  && releases=https://github.com/psviderski/uncloud/releases/download \
  && if [ "$UNCLOUD_VERSION" = nightly ]; then \
  url="$releases/nightly" \
  && sha=$(curl -fsSL --retry 3 "$url/checksums.txt" | awk -v file="$file" '$2 == file { print $1 }'); \
  else \
  url="$releases/v$UNCLOUD_VERSION" \
  && eval "sha=\$UC_SHA256_${TARGETARCH}"; \
  fi \
  && curl -fsSL --retry 3 -o /tmp/uc.tar.gz "$url/$file" \
  && echo "${sha}  /tmp/uc.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/uc.tar.gz -C /usr/local/bin uc

FROM node:24-alpine AS runtime

# Git operations use both HTTPS and SSH at runtime.
RUN apk add --no-cache ca-certificates git openssh-client \
  && npm install --global pnpm@12.4.2

COPY --from=uc /usr/local/bin/uc /usr/local/bin/uc
# Talks to the builders, which run the same release (packages/uncloud/src/builder.ts).
COPY --from=moby/buildkit:v0.35.2 /usr/bin/buildctl /usr/local/bin/buildctl

WORKDIR /app
ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=3001

COPY --from=build --chown=node:node /app/runtime ./
COPY --from=build --chown=node:node /app/apps/web/build ./build
COPY --from=build --chown=node:node /app/apps/web/server.js ./server.js
COPY --from=build --chown=node:node /app/apps/web/src/generated-env.ts ./src/generated-env.ts
COPY --from=build --chown=node:node /app/apps/web/drizzle.config.ts ./drizzle.config.ts

# adapter-node's build is self-contained; static assets are already in build.
# Keep src because varlock uses its generated environment types at startup.
# drizzle-kit reads tsconfig.json when loading its config, and this one extends the unshipped .svelte-kit.
RUN rm -rf static tsconfig.json

USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3001/').then((response) => process.exit(response.ok ? 0 : 1)).catch(() => process.exit(1))"]
# adapter-node assumes https unless ORIGIN is set, which breaks Better Auth on a plain
# http APP_URL. APP_URL is the public URL, so it is the right default origin.
CMD ["sh", "-c", "export ORIGIN=\"${ORIGIN:-$APP_URL}\" && exec node server.js"]
