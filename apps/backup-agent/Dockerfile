# Build stages run on the builder's own CPU, whatever the image's: emulating them is far too slow.
FROM --platform=$BUILDPLATFORM golang:1.26.1-alpine AS build

WORKDIR /src

COPY go.mod ./
COPY *.go ./
RUN go test ./...
# Clowder's release version (root package.json), passed by CI as a build arg.
ARG APP_VERSION=dev
ARG TARGETARCH
RUN CGO_ENABLED=0 GOARCH=$TARGETARCH go build -ldflags="-w -s -X main.version=${APP_VERSION}" -o /out/clowder-backup .


FROM --platform=$BUILDPLATFORM alpine:3.23.3 AS tools

ARG TARGETARCH
ARG WALG_VERSION=3.0.11
ARG WALG_SHA256_amd64=5ae51836fcdd979b313780d8c35710c63dcf909b4cbf5774b838b3444ceb4bc5
ARG WALG_SHA256_arm64=cf80a0f28cff30cffb97a61816a272ea52436d9245b541d86322a5f412a53179
ARG RESTIC_VERSION=0.20.0
ARG RESTIC_SHA256_amd64=0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7
ARG RESTIC_SHA256_arm64=1188daded239bccb5952a01d2ad33e77a0d3dc34f9d9fc1e7fdda618d44938ef

RUN apk --no-cache add curl \
    && walg_arch=$([ "$TARGETARCH" = arm64 ] && echo aarch64 || echo amd64) \
    && curl -fsSL --retry 3 -o /wal-g \
        "https://github.com/wal-g/wal-g/releases/download/v${WALG_VERSION}/wal-g-pg-24.04-${walg_arch}" \
    && curl -fsSL --retry 3 -o /restic.bz2 \
        "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_${TARGETARCH}.bz2" \
    && eval "walg_sha=\$WALG_SHA256_${TARGETARCH} restic_sha=\$RESTIC_SHA256_${TARGETARCH}" \
    && printf '%s  /wal-g\n%s  /restic.bz2\n' "$walg_sha" "$restic_sha" | sha256sum -c - \
    && bunzip2 /restic.bz2 \
    && chmod 755 /wal-g /restic


# WAL-G's builds need glibc. The agent starts its helpers from this same image.
FROM debian:trixie-slim

RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

COPY --from=docker:28.5.2-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=tools /wal-g /restic /usr/local/bin/
COPY --from=build /out/clowder-backup /usr/local/bin/clowder-backup

ENTRYPOINT ["clowder-backup"]
CMD ["run"]
