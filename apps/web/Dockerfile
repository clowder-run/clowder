# Build stages run on the builder's own CPU, whatever the image's: emulating them is far too slow.
FROM --platform=$BUILDPLATFORM node:24-trixie AS base

RUN npm install --global pnpm@12.21.0

WORKDIR /app

FROM base AS deps

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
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
    && find apps/web/build -name '*.map' -delete \
    && find packages/db/src/migrations -name snapshot.json -delete

# Apart from the build, which is the same for every CPU: varlock has a native helper, so the runtime
# packages are the ones for the image's.
FROM build AS runtime-packages

ARG TARGETARCH

RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
    NODE_ENV=production APP_SECRET=build-only-secret-that-is-not-used-at-runtime APP_URL=http://localhost:3001 DATABASE_URL=postgresql://build:build@localhost:5432/build \
    pnpm --config.allow-unused-patches=true deploy --filter @clowder/clowder --prod --cpu=$([ "$TARGETARCH" = arm64 ] && echo arm64 || echo x64) /app/runtime --legacy

# The Uncloud CLI that ProvisionCluster uses to create clusters over SSH. Keep the version in sync
# with github.com/psviderski/uncloud in apps/sidecar/go.mod, and the hashes with its checksums.txt.
FROM --platform=$BUILDPLATFORM alpine:3.24 AS uc

ARG TARGETARCH
ARG UNCLOUD_VERSION=0.22.0
ARG UC_SHA256_amd64=6b75557db63a7c6e43701bc8d6a74d4cc3a1dca48c82bb1f08f4b9809345c816
ARG UC_SHA256_arm64=99927c93807029a8cf7104405808f9dca0c428c0edbf6ab9f25254c9475b5ff2

RUN apk --no-cache add curl \
    && curl -fsSL --retry 3 -o /tmp/uc.tar.gz \
        "https://github.com/psviderski/uncloud/releases/download/v${UNCLOUD_VERSION}/uc_linux_${TARGETARCH}.tar.gz" \
    && eval "sha=\$UC_SHA256_${TARGETARCH}" \
    && echo "${sha}  /tmp/uc.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/uc.tar.gz -C /usr/local/bin uc

# Node 24, same as the worker image. The user keeps the name and id it had in the node image.
FROM alpine:3.24 AS runtime

# Git operations use both HTTPS and SSH at runtime.
RUN apk add --no-cache nodejs ca-certificates git openssh-client \
    && addgroup -g 1000 node \
    && adduser -u 1000 -G node -s /bin/sh -D node

COPY --from=uc /usr/local/bin/uc /usr/local/bin/uc
# Talks to the builders, which run the same release (packages/uncloud/src/builder.ts).
COPY --from=moby/buildkit:v0.35.2 /usr/bin/buildctl /usr/local/bin/buildctl

WORKDIR /app
# SvelteKit refuses bodies over 512K by default, but the API takes Compose files of up to 1 MiB.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3001 \
    BODY_SIZE_LIMIT=8M
# Picks the backup agent of the same release.
ARG APP_VERSION
ENV APP_VERSION=$APP_VERSION

# The build bundles every package except the `dependencies` in package.json.
COPY --from=runtime-packages --chown=node:node /app/runtime/package.json /app/runtime/.env.schema ./
COPY --from=runtime-packages --chown=node:node /app/runtime/node_modules ./node_modules
COPY --from=build --chown=node:node /app/apps/web/build ./build
COPY --from=build --chown=node:node /app/apps/web/server.js ./server.js
# varlock uses its generated environment types at startup.
COPY --from=build --chown=node:node /app/apps/web/src/generated-env.ts ./src/generated-env.ts
# Not drizzle-kit anymore, but the pre-deploy hook of every installed compose.yml runs this path.
COPY --from=build --chown=node:node /app/apps/web/dist/bin.cjs ./node_modules/drizzle-kit/bin.cjs
COPY --from=build --chown=node:node /app/packages/db/src/migrations ./migrations

USER node
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD wget -q -Y off -T 4 -O /dev/null --header "${ADDRESS_HEADER:-x-forwarded-for}: $(yes 127.0.0.1 | head -n "${XFF_DEPTH:-1}" | paste -sd, -)" http://127.0.0.1:3001/
# adapter-node assumes https unless ORIGIN is set, which breaks Better Auth on a plain
# http APP_URL. APP_URL is the public URL, so it is the right default origin.
CMD ["sh", "-c", "export ORIGIN=\"${ORIGIN:-$APP_URL}\" && exec node server.js"]
