FROM node:24-trixie AS build

RUN npm install --global pnpm@12.4.2

WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches ./patches

RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
    pnpm fetch --store-dir /pnpm/store

COPY . .

# Install scripts only generate web env types and SvelteKit files, which the worker never uses.
RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
    pnpm install --prod=false --offline --frozen-lockfile --ignore-scripts --store-dir /pnpm/store \
    && pnpm --filter @clowder/worker build

# The Uncloud CLI that ProvisionCluster uses to create clusters over SSH. Keep the version and
# hashes the same as in apps/web/Dockerfile.
FROM alpine:3.24 AS uc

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

# The bundle is self-contained, so the runtime is just Node (24, same as the web image), the
# git/ssh clients the Git watcher and cluster setup shell out to, and uc.
FROM alpine:3.24 AS runtime

RUN apk add --no-cache nodejs git openssh-client ca-certificates

COPY --from=uc /usr/local/bin/uc /usr/local/bin/uc
# Talks to the builders, which run the same release (packages/uncloud/src/builder.ts).
COPY --from=moby/buildkit:v0.35.2 /usr/bin/buildctl /usr/local/bin/buildctl
COPY --from=build /app/apps/worker/dist/worker.mjs /app/worker.mjs

ENV NODE_ENV=production
USER nobody
CMD ["node", "/app/worker.mjs"]
