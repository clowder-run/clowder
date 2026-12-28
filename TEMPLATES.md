# Templates

Service templates live in `/templates`. Each app is a folder named with its **app id** (letters, numbers, dots, underscores, and hyphens).

```
templates/
  postgresql/
    manifest.json
    logo.svg
    versions/
      18/
        compose.yaml
        k8s.yaml
        .env
```

Clowder lists every valid app under this directory on the **New resource** page (`/projects/<projectId>/create`) and in the canvas add palette. Apps with `"type": "database"` appear under **Databases**; everything else appears under **Templates**. Templates are bundled into the app at build time, so rebuild after adding or changing one.

## Layout

| Path                                                | Required | Purpose                                                                 |
| --------------------------------------------------- | -------- | ----------------------------------------------------------------------- |
| `templates/<appid>/manifest.json`                   | yes      | Display name, description, and resource type                            |
| `templates/<appid>/logo.svg` or `logo.png`          | no       | Icon on the template card. See [Logo](#logo), or set `icon` in manifest |
| `templates/<appid>/versions/<version>/compose.yaml` | yes      | Compose file deployed for this version (`compose.yml` is also accepted) |
| `templates/<appid>/versions/<version>/k8s.yaml`     | no       | Kubernetes manifests, so the version also runs on Kubernetes clusters   |
| `templates/<appid>/versions/<version>/.env`         | no       | Environment variables seeded onto the resource                          |

`<appid>` and `<version>` must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`; other folders are ignored. Versions are sorted newest-first using numeric comparison (`18` > `16`, `1.10` > `1.9`).

Apps with a missing manifest, a manifest that fails the schema below, or no version folder containing a compose file are skipped silently. A `k8s.yaml` without a compose file is ignored. Malformed JSON is not skipped: it throws when the templates load and breaks the whole list.

## `manifest.json`

```json
{
    "name": "PostgreSQL",
    "description": "Relational database for apps that need durable SQL storage.",
    "type": "database",
    "engine": "postgresql"
}
```

| Field         | Required      | Notes                                                                                                                                                  |
| ------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`        | yes           | Shown on the template card and used as the default resource name                                                                                       |
| `description` | yes           | Short summary under the name. Clamped to two lines on the template card                                                                                |
| `type`        | yes           | `compose` for an app, or `database`. `database` puts the app under **Databases** and requires `engine`                                                 |
| `engine`      | with database | One of `postgresql`, `mongodb`, `mariadb`, `mysql`, `clickhouse`, `redis`, `dragonfly`. `postgresql` adds the connection URL panel on the service page |
| `icon`        | no            | [SVGL](https://svgl.app) slug, without `.svg` (for example `postgresql`). Used when `logo.svg` / `logo.png` is missing                                 |
| `tags`        | no            | Category pills and the category filter on the template card (`storage`, `media`, …). They do not change the group                                      |
| `resources`   | no            | Companion resources, see below                                                                                                                         |

## Companion resources

Every service is a resource of its own: a database, a cache, and the app's own workers and helpers too. Only a `-metrics` exporter shares its database's file. Declare each companion in the manifest and put its files in a folder of that name inside the version:

```json
{ "resources": { "db": { "name": "Database", "engine": "postgresql" } } }
```

```
versions/16/
  compose.yaml   .env        # the app
  db/
    compose.yaml   .env      # the database, created as its own resource
```

Creating the template creates one canvas resource per folder, named `<resource name> <companion name>` (`Forgejo Database` here), and puts the app and its companions in one canvas group named after the resource. The group only draws them together: each has its own Compose file and deploys on its own. `engine` makes the companion a `database` resource; omit it for a plain `compose` one. A version only ships the companions it needs, and a folder not named in `resources` is ignored.

Variables stay with the resource that owns them. The app's `.env` reads what it needs with `{{ db.NAME }}`, which becomes a reference to the created resource (`{{ <resourceId>.NAME }}`), so the canvas draws the edge and the secret lives only on the database:

```
DB_HOST={{ db.POSTGRES_INTERNAL_HOST }}
DB_PASSWORD={{ db.POSTGRES_PASSWORD }}
```

`NAME` is a variable in the companion's `.env` or one of its built-ins. Built-ins are named after the companion's Compose service key, so a service called `postgres` gives `{{ db.POSTGRES_INTERNAL_HOST }}`. References only work in `.env`, never in `compose.yaml`, so pass them to containers through a variable (`DB_HOST: ${DB_HOST}`). Required variables and secrets are collected across all the resources. A reference may point at another reference (it resolves through each resource), but a value that leads back to itself fails the deploy.

A companion reads the app with `{{ app.NAME }}`, and other companions by their key, so a worker never holds a second copy of a secret:

```
SECRET_KEY={{ app.SECRET_KEY }}
DB_HOST={{ app.DB_HOST }}
```

Take database settings from the app too, so pointing the app at another database moves its worker along. Only when the app also references the companion (Typebot and its viewer) does the companion read the database itself: the two would otherwise lead back to each other.

A volume a companion shares with the app keeps the app's name for it. Add `APP_PREFIX={{ app.CLOWDER_PREFIX }}` to the companion's `.env` and pin the name in its Compose file, exactly like this: copies and forks recognize it, and it still matches when the app's name prefix is turned off.

```yaml
volumes:
    twenty_storage:
        name: ${APP_PREFIX:+${APP_PREFIX}-}twenty_storage
```

Deploys that share a volume run one after the other, so it exists on one machine only.

Resources deploy independently, so `depends_on` cannot cross them: the app may start before its database is healthy and relies on `restart: unless-stopped` to retry.

## Logo

Use the project's real SVG logo as `templates/<appid>/logo.svg`. Look on [selfh.st icons](https://selfh.st/icons) first (`https://cdn.jsdelivr.net/gh/selfhst/icons/svg/<name>.svg`), then the project's official brand assets. Never use a favicon. `logo.png` also works; `logo.svg` wins when both exist. Local logos are inlined into the build.

If there is no local file, set `"icon"` in the manifest to an [SVGL](https://svgl.app) library name. Clowder loads it from `https://api.svgl.app/svg/<icon>.svg`.

## Compose and environment

Name the main service after the app id (`windmill`) and its helpers `<appid>-<role>` (`windmill-worker`), never `server`, `worker` or `db`: the canvas shows these names. A service that is a product of its own keeps its name (`postgres`, `redis`, `temporal`).

`compose.yaml` is copied onto the new resource as-is (after secret expansion). Do not use `env_file: .env` or a fixed `container_name`: Clowder stores `.env` values as the resource's Variables and substitutes them into the compose file at deploy time, so pass them to containers explicitly (`POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}`).

A resource's only service also gets every Variable it doesn't list. If a name means something else to the app (Immich listens on `IMMICH_HOST`), set `x-clowder: { variables: false }` on the service, which then gets only what its `environment` passes. The services of an app split over several resources all set it.

`.env` uses standard `NAME=value` syntax (quotes, `export`, and comments are supported). Those variables are created on the resource so they can be edited under **Environment**. Values are interpolated like Compose at deploy time, so they can build on other variables and built-ins (`FORGEJO_HOST=${FORGEJO_SERVICE_NAME}.${CLOWDER_DOMAIN}`); write `$$` for a literal `$`.

Leave a value empty (`ADMIN_EMAIL=`) to make it required: the deploy screen asks for it and the resource can't be created until it is set. Only a bare `KEY=` counts (`KEY=""` and `export KEY=` do not), and the value entered there must be a single line.

Clowder also provides these variables at deploy time. A variable you define with the same name overrides any of them.

| Variable                  | Value                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------- |
| `<SERVICE>_SERVICE_NAME`  | The service's deployed name, e.g. `my-db-k3f9x2-postgres`                                    |
| `<SERVICE>_INTERNAL_HOST` | Its cluster-internal hostname, e.g. `my-db-k3f9x2-postgres.internal`                         |
| `<SERVICE>_PUBLIC_DOMAIN` | The hostname from its `x-ports`, only when one is set                                        |
| `CLOWDER_PREFIX`          | The resource prefix, e.g. `my-db-k3f9x2`, or empty when prefixing is off                     |
| `CLOWDER_DOMAIN`          | The cluster's reserved domain, read on every deploy, e.g. `abc.uncld.dev`. Unset without one |
| `CLOWDER_PROJECT_NAME`    | The project's name                                                                           |
| `CLOWDER_PROJECT_ID`      | The project's id                                                                             |
| `CLOWDER_RESOURCE_NAME`   | The resource's name                                                                          |
| `CLOWDER_RESOURCE_ID`     | The resource's id                                                                            |

`<SERVICE>` is the Compose service key uppercased with non-alphanumerics turned into `_` (`postgres-metrics` → `POSTGRES_METRICS`). The prefix is the resource's slug plus six random characters, fixed at creation; template resources are always prefixed. Bare service names in `environment` values (`http://server`) and `x-caddy` upstreams are rewritten to the prefixed names.

Build public hostnames from `<SERVICE>_SERVICE_NAME`, not a fixed name, so two copies of a template don't claim the same host. Prefer `CLOWDER_DOMAIN` over `{{ DNS }}` when the value should follow domain changes: `${APP_HOST:-app.${CLOWDER_DOMAIN}}:8080/https`.

`x-ports` follows Uncloud: `[hostname:]container_port/https` for HTTP(S) ingress, and `published:container/tcp@host` (or `/udp@host`) for raw TCP or UDP. Uncloud does not route TCP or UDP through ingress, so those ports need `@host`.

For a `postgresql` database, include `POSTGRES_USER`, `POSTGRES_PASSWORD`, and `POSTGRES_DB`, and put the Postgres service first in `compose.yaml` (or mark it with `x-clowder: { engine: postgres }`, which wins over order). The service page builds:

- an **internal** URL at `<prefix>-<compose-service>.internal:5432`
- an **external** URL only when that service publishes container port 5432 over TCP (`ports` or Uncloud `x-ports`)

## Kubernetes

A version with `k8s.yaml` next to its `compose.yaml` also runs on Kubernetes clusters, under the same app id, logo and versions. Clowder never translates one into the other. On a Kubernetes cluster the palette lists only those versions, and the resource is `manifests`; a database keeps its `engine` in its settings.

- Write plain multi-document YAML. Clowder applies it into the project's namespace, so leave `metadata.namespace` out.
- `.env` is shared with Compose. Each value fills the container `env` entries of the same name that have neither `value` nor `valueFrom` (`- name: POSTGRES_PASSWORD`), so one generated secret can feed several containers. Values go in as written: Kubernetes doesn't interpolate `${…}`, but `$(NAME)` reads another env entry of the same container.
- Keep credentials as plain `value` entries. References (`{{ id.KEY }}`) read a manifests resource's env values and `<WORKLOAD>_INTERNAL_HOST`, not `valueFrom`. Name the workload like the Compose service (`postgres`), so both kinds hand out `POSTGRES_INTERNAL_HOST`.
- Object names are fixed, so a second copy of the template in the same project fails to deploy until it is renamed.
- A database is a StatefulSet with `volumeClaimTemplates` and a headless Service selecting it. It needs a default StorageClass: without one, the palette explains why it offers no databases.
- `{{ DNS }}` and companion resources don't work on Kubernetes; a version with either doesn't ship `k8s.yaml`.

## Secret placeholders

Placeholders in `.env` values, `compose.yaml` and `k8s.yaml` (the app's and every companion's) are expanded **once**, when the resource is created. Each placeholder generates a new value.

| Placeholder    | Result                                                                        |
| -------------- | ----------------------------------------------------------------------------- |
| `{{ UUID }}`   | A random UUID (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`)                        |
| `{{ 32 }}`     | 32 random letters and digits (`A–Z`, `a–z`, `0–9`)                            |
| `{{ HEX 64 }}` | A random string of 64 hexadecimal digits, for apps that want a key in hex     |
| `{{ DNS }}`    | The cluster's reserved domain, e.g. `files.{{ DNS }}` → `files.abc.uncld.dev` |

Spaces inside the braces are optional and case is ignored (`{{uuid}}` and `{{32}}` work). `{{ N }}` and `{{ HEX N }}` accept any length from 1 to 256.. Creating a template that uses `{{ DNS }}` fails when the cluster has no reserved domain.

Example `.env`:

```
POSTGRES_USER=postgres
POSTGRES_PASSWORD={{ 32 }}
POSTGRES_DB=app
API_TOKEN={{ UUID }}
```

Do not reuse the same placeholder when two fields must share a value: each `{{ }}` is generated independently. Put the secret in one environment variable and reference that variable from compose instead.
