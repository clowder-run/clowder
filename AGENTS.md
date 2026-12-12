# Clowder

No vendor lock-in PaaS dashboard on top of Uncloud. pnpm monorepo, driven by **vite-plus (`vp`)**, not plain vite/vitest/eslint/prettier.

## Layout

- `apps/web`: SvelteKit app (adapter-node). The browser calls oRPC over one WebSocket at `/rpc` (`src/lib/server/rpc-socket.ts`, attached by `server.js` in production and `rpc-socket-plugin.ts` in dev); `src/routes/rpc/[...rest]` only serves the REST API for API keys. `src/routes/api/v1` serves the versioned API for API keys (`packages/api/src/public-api.ts`), the contract Terraform and Alchemy providers build on: change it only additively, and review `apps/docs/openapi-v1.json`, the snapshot `tests/api/public-api.test.ts` checks. Starts the effect-mq worker from `hooks.server.ts` (never during build) unless `USE_INTERNAL_WORKER=false`.
- `apps/sidecar`: Go HTTP API wrapping Uncloud; runs as root on cluster machines. `cmd/openapi` emits its OpenAPI spec. `/api/v1/cluster/connect` upgrades to a raw connection to the Uncloud API (how the worker runs `uc` against a cluster), `/api/v1/services/{id}/spread` starts a global service on machines that have none, never touching existing containers, `DELETE /api/v1/machines/{id}` removes a machine like `uc machine rm`, refusing the one it connects through, and `PUT /api/v1/cluster/domain/records` points the reserved domain at the machines whose Caddy answers, like uc after deploying Caddy.
- `apps/worker`: standalone worker image (`ghcr.io/clowder-run/worker`) for `USE_INTERNAL_WORKER=false`. Vite bundles `src/index.ts` and every dependency into one `dist/worker.mjs`; the image is Alpine with Node, git, ssh and `uc`. Both it and `apps/web` start the worker through `@clowder/api/worker`.
- `packages/api`: oRPC routers and business logic. Packages export `src/*.ts` directly; `dist/` is only `tsc -b` output.
- `packages/db`: Drizzle schema and queries. Migrations live in `packages/db/src/migrations` and **also include** `packages/workflows/src/schema.ts` (effect-mq tables).
- `packages/workflows`: effect-mq jobs (`InitializeCluster`, `DeployResource`, `ReconcileBucket`, `ProvisionCluster`, `AddMachine`), the worker runtime and what every deployment target shares. Uncloud-specific job bodies live in `packages/uncloud`; the runtime wires them to their jobs. `internal/monitoring/compose.yaml` is the monitoring stack `InitializeCluster` deploys; `internal/sidecar/compose.yaml` is the sidecar `ProvisionCluster` deploys to clusters it creates over SSH with the `uc` CLI: HTTPS on port 51443 with a self-signed certificate pinned in `clusters.sidecar_certificate`. The cluster row exists from the start; its setup state sits in `clusters.provisioning` (keys in the encrypted `provisioning_secrets`) until it's ready, and each attempt is a `ProvisionCluster` deployment. A server being added to a ready cluster sits in `clusters.pending_machine` (key in the encrypted `pending_machine_key`); each `AddMachine` attempt runs `uc machine add` through the sidecar's connect relay on a private Unix socket, then spreads the sidecar, Caddy and Alloy to the new machine and, for a public one, points the reserved domain at it.
- `packages/s3`: S3 providers (Generic, RustFS, R2) and the AWS SDK client behind `/s3` connections and `bucket` resources. `src/providers/index.ts` is the client-safe catalog; the other provider files are server-only.
- `packages/uncloud`: everything server-side that is Uncloud-specific. The sidecar client (`src/index.ts`; `openapi.json` and `src/generated/` are committed artifacts), Compose formatting and interpolation (`compose.ts`), `x-ports`/`x-caddy` ingress, Caddy, the monitoring stack, the Compose edits behind the canvas (`compose-*.ts`) and the plain async bodies of the Uncloud jobs (`provision-cluster.ts`, `add-machine.ts`, `initialize-cluster.ts`, `sandbox.ts`). It depends on `db`, `s3` and `config`, never on `workflows`, and doesn't use effect; anything that needs the job queue is passed in by the runtime.
  Image builds: a builder is an internal resource (`builders` row) running a privileged BuildKit service; `build.ts` checks out the deployment's commit (passed in by the runtime, like the job queue), drives BuildKit with `buildctl` over `uc exec` and pushes to each machine's unregistry on port 51500, without any registry. Images are named `clowder.internal/<slug>/<service>` and are never pulled. The images bundle `buildctl` at the version of `BUILDKIT_IMAGE` (`tests/workflows/bundled-uc.test.ts`).
- `packages/kubernetes`: everything server-side for Kubernetes clusters, the counterpart of `packages/uncloud`: an undici client for the API server (URL, CA and ServiceAccount token; no `@kubernetes/client-node`), manifest checks, server-side apply into one namespace per project, pruning by the `clowder.run/resource` label, rollouts, pod logs, `checkCluster`, `deployToKubernetes` and `removeFromKubernetes`. `src/service-account.yaml` is the role users apply. Same rules as `packages/uncloud`: depends on `db` and `config` only, no effect. Its tests start a k3s container.
- `packages/config`: shared `tsconfig.base.json` and `src/env.ts`, the one place packages read env. Also the target-agnostic `.env` text helpers (`env-lines.ts`), `{{ id.KEY }}` references (`variable-reference.ts`) and the CA-pinned undici pools both cluster clients share (`pinned-agent.ts`).
- `packages/alchemy`: the Alchemy (v2, Effect-based) provider for Clowder, `@clowder-run/alchemy`, built only on `/api/v1` with `fetch`: `Project`, `Resource` (saves, then deploys and waits; Docker-style `image`/`ports`/... props instead of `spec` write a one-service Compose file client-side, `src/Container.ts`), `S3Connection` and `Bucket`, plus `providers()` with the `Clowder` auth provider (`CLOWDER_URL`, `CLOWDER_API_KEY` in CI). Tests drive it against `publicRouter` over HTTP (`tests/clowder-api.ts`): `tests/api/alchemy-*` with a stubbed worker, `tests/workflows/alchemy-buckets-rustfs.test.ts` on RustFS and `tests/kubernetes/alchemy-provider.test.ts` on k3s with the real deploy job. Alchemy only reconciles changed props; `alchemy drift` (`Drift.repair`) is what undoes dashboard edits. Docs: `apps/docs/content/docs/(guide)/iac`.
- `packages/trees`: Svelte 5 bindings for `@pierre/trees` (`<FileTree>`, `createFileTree`, reactive selection/search). Tests in `tests/trees` run and type-check from this package.
- `tests/`: all TS tests live here (`api`, `uncloud`, `kubernetes`, `workflows`, `web`), not beside the source. Go tests stay in `apps/sidecar`.

## Commands

- `pnpm check`: lint, then `vp fmt --write`. `pnpm check-types`: `tsc -b` / `svelte-check` in every package.
- `pnpm test`: runs three separate configs, root `vite.config.ts` (api/uncloud/kubernetes/workflows), `apps/web/vite.config.ts` (tests/web) and `packages/trees/vite.config.ts` (tests/trees).
- Single test: `pnpm exec vp test run tests/api/git.test.ts`. For web tests: `pnpm --dir apps/web exec vp test run ../../tests/web/<file>.test.ts`. For tree tests (needs its Svelte plugin and jsdom): `pnpm --dir packages/trees exec vp test run ../../tests/trees/<file>.test.ts`.
- Go: `go -C apps/sidecar test ./...`.
- After changing sidecar routes or schemas: `pnpm uc:refresh` (needs Go) and commit both `openapi.json` and the generated types.
- DB: `pnpm db:start` runs `compose.dev.yaml` (Postgres on host port **5435**, Dragonfly on **6380**); `pnpm dev` runs it plus `pnpm db:migrate` first. Use `pnpm db:generate` for new migrations and `pnpm db:migrate` to apply them. The image never migrates on start; `compose.yml` runs `drizzle-kit migrate` as an `x-pre_deploy` hook.

## Gotchas

- Post-release: breaking changes are a big deal. No backfill, no backwards compatibility, data loss in migrations is NOT fine.
- Legacy `stoat` names are deliberate wherever state outside this release holds them: HKDF key labels, advisory lock and schedule names, `compose.yml` service, volume and database names, monitoring service names and volumes, the GeoIP host path, and S3 key names. Running installs, Git hosts, clusters and providers depend on them. Don't rename them.
- Backend tests need Docker. Testcontainers starts one `postgres:18-alpine`, and `tests/setup.ts` overwrites `DATABASE_URL`, so the dev DB is never used.
- Env is managed by varlock: `.env.schema` in `apps/web` and `packages/db`. `postinstall` / `pnpm env:generate` regenerates `apps/web/src/generated-env.ts` and `packages/db/src/env.ts`. Edit the schema instead of those generated files. Packages read `APP_SECRET`, `APP_URL` and `DATABASE_URL` through `@clowder/config/env`, never `process.env` directly.
- `clusters.kind` is `uncloud` or `kubernetes`. Kubernetes clusters have no sidecar, so `sidecar_url` and `sidecar_token` are null and their API server credentials live in `kubernetes_clusters`. Reach Uncloud through `uncloudMiddleware` or `uncloudClient` (both reject Kubernetes clusters with `PRECONDITION_FAILED`) or `hasSidecar` in jobs, never `ucClient(cluster.sidecarUrl, ...)` directly. Kubernetes resources have `type: "manifests"`.
- drizzle-orm and drizzle-kit are v1 RCs pinned in the `pnpm-workspace.yaml` catalog. `db.query` is RQBv2: relations live in `packages/db/src/relations.ts` (`defineRelations`), and `where` takes objects, not callbacks. Migrations are one folder per migration (`<timestamp>_<name>/migration.sql`).
- Use `effect` only for effect-mq job and queue code in `packages/workflows` and the worker bootstrap, and in `packages/alchemy`, where Alchemy requires it. Don't add it elsewhere; existing `Match`/`Predicate` imports in `apps/web` and `packages/api` are legacy, not a pattern. It is pinned to `4.2.1` (Effect v4, not v3 APIs; SQL lives in `effect/sql`, not `effect/unstable/sql`).
- oRPC is v2 beta, so load the `orpc` skill instead of relying on v1 knowledge.
- Icons are Phosphor (`phosphor-svelte/lib/<Name>Icon`), bold by default from the root layout; see `DESIGN.md`. Importing from `phosphor-svelte` directly pulls in the whole set.
- `nuqs-svelte` is patched through `patches/`.
- The web and worker images bundle `uc` (`UNCLOUD_VERSION` and hashes in `apps/web/Dockerfile` and `apps/worker/Dockerfile`, checked by `tests/workflows/bundled-uc.test.ts`). Keep it in sync with `github.com/psviderski/uncloud` in `apps/sidecar/go.mod`: `ProvisionCluster` installs the daemon at the bundled CLI's version, `AddMachine` at the version the cluster runs. Never pass `--yes` to `uc machine init` unless the user confirmed a reset, nor to `uc machine add`: it wipes an already-initialised server.
- Lint includes custom `anti-slop` oxlint plugins (`tools/oxlint/anti-slop`), configured in the root `vite.config.ts`. They ban module mocking, object parameters, `unknown` params/returns, runtime `typeof`, chained or unexplained type assertions (they need a safety comment), `filter().map()`, and manual Effect `_tag` handling, among other things.
- Formatting uses 4 spaces, double quotes, and semicolons.

## Docs

- `DESIGN.md`: UI design contract. Reuse `apps/web/src/lib/components/ui` and follow the canvas resource panel and cluster detail page. Use the m3-svelte skill only if asked; this app uses shadcn-svelte components.
- Loading states in `apps/web` use the shared skullet-backed `Skeleton` component (`$lib/components/ui/skeleton`) for every placeholder. Keep page-level loading layouts full height when the loaded view fills the page.

## Things you have to always follow as a clanker

- use nuqs-svelte where possible instead of the usual $state, search params should be used godly.
- keep it simple, minimal and follow best practices.
- always use skullet (https://skullet.lochie.me) through the shared `Skeleton` for skeletons.
- the code should be readable by a human.
- do your research before a medium+ sized change.
- think like a senior engineer
- creating things (API keys, members, etc.) happens in a dialog, never in an inline card/form. Destructive confirmations use `alert-dialog` (see `settings/confirm-dialog.svelte`), never `confirm()`/`alert()`.
- stop fucking adding descriptions to frames.
