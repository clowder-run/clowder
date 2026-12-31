FROM node:24-trixie-slim AS build

RUN npm install --global pnpm@12.21.0

WORKDIR /app

COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY patches ./patches

RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
    pnpm fetch --store-dir /pnpm/store

COPY . .

# Install scripts are skipped; the site still needs the web app's generated SvelteKit tsconfig,
# which Vite reads for the hero. sync loads the web Vite config, so it validates dummy env values.
RUN --mount=type=cache,id=clowder-pnpm,target=/pnpm/store \
    pnpm install --prod=false --offline --frozen-lockfile --ignore-scripts --store-dir /pnpm/store \
    && NODE_ENV=production APP_SECRET=build-only-secret-that-is-not-used-at-runtime APP_URL=http://localhost:3001 DATABASE_URL=postgresql://build:build@localhost:5432/build \
        pnpm --filter @clowder/clowder exec svelte-kit sync \
    && pnpm --filter @clowder/site build \
    && node apps/site/scripts/precompress.mjs

# Every page is prerendered, so the image is just a static file server.
FROM caddy:2-alpine

COPY apps/site/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/site/dist /srv

EXPOSE 80
