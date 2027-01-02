<div align="center">

  <img alt="clowder logo" src="https://raw.githubusercontent.com/clowder-run/Clowder/refs/heads/master/apps/web/static/clowder-wordmark.svg" />

  <p align="center">
    <strong>A self-hosted PaaS (Platform as a Service) for <a href="https://uncloud.run/">Uncloud</a> and <a href="https://kubernetes.io/">Kubernetes</a>.</strong>
  </p>

  <p align="center">
    <img src="https://shieldcn.dev/group/github/stars/clowder-run/Clowder+github/forks/clowder-run/Clowder+github/license/clowder-run/Clowder.svg?variant=outline" alt="badges">
  </p>
</div>
<br/>

<!-- <img width="2240" height="1337" alt="image" src="https://github.com/user-attachments/assets/23fdd9c0-b7e0-4926-b6af-1bc202e97e25" /> -->
<!-- <img width="2258" height="1355" alt="image" src="https://github.com/user-attachments/assets/8c89768c-b6ec-4808-9339-f970b037556c" /> -->
<img alt="A repository is deployed on the Clowder canvas, connected to PostgreSQL, scaled to three replicas and monitored, then the project grows" src=".github/demo.gif" />

## Features

Clowder lets you manage multiple [Uncloud](https://uncloud.run) and [Kubernetes](https://kubernetes.io) clusters from a single dashboard. Clowder itself is installed on an Uncloud cluster.

- **Clusters** - Connect existing Uncloud or Kubernetes clusters, or create an Uncloud cluster on a fresh server over SSH.
- **Projects & Resources** - Group workloads into projects and environments, and deploy Docker Compose on Uncloud or Kubernetes manifests on Kubernetes.
- **Templates** - One-click deploys for common apps and databases (ClickHouse, Dragonfly and PostgreSQL on Kubernetes; full catalog on Uncloud).
- **Git** - Connect Forgejo, GitHub (incl. Enterprise) or any Git server via token, SSH or OAuth, then deploy Compose files or Kubernetes manifests straight from your repos.
- **Image builds** - Build images from your repo's Dockerfiles with BuildKit on Uncloud clusters, no registry needed.
- **Backups** - Scheduled volume, PostgreSQL and MySQL/MariaDB backups to S3 on Uncloud clusters.
- **Variables** - Per-resource environment variables and cross-resource references.
- **Deployments** - Deployment history with live build/deploy logs.
- **Logs & Terminal** - Live log tailing, historical log search, container/pod terminals and PostgreSQL table/SQL queries.
- **Observability** - Cluster metrics and stored logs powered by GreptimeDB and Alloy.
- **S3 Buckets** - RustFS, Cloudflare R2, Hippius and Generic S3 connections to manage buckets and scoped access keys.
- **Sandboxes** - Containers you SSH into on Uncloud clusters, for experiments, dev environments or AI agents.
- **Multi-Cluster** - Mix Uncloud and Kubernetes clusters; each project targets one cluster (multiple projects can share a cluster).
- **Organizations** - Multi-tenant, with per-member permissions, API keys and audit logs.
- **Self-Hostable** - Your servers, your data.

### Uncloud vs Kubernetes

| Feature                   | Uncloud                                                                     | Kubernetes                                                                                      |
| ------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Cluster setup             | Provision over SSH, add/remove machines, or connect an existing sidecar     | Connect an existing cluster with a ServiceAccount token (no agent installed)                    |
| Workloads                 | Docker Compose and Docker images                                            | Kubernetes manifests and Docker images                                                          |
| Git deploys               | Compose files, config files and app repositories                            | Manifest files or directories (`.yaml`/`.yml`)                                                  |
| Image builds              | BuildKit on cluster machines, pushed to Uncloud's registry                  | No                                                                                              |
| Templates                 | Full app and database catalog                                               | ClickHouse, Dragonfly and PostgreSQL                                                            |
| Domains & HTTPS           | Managed Caddy, custom domains and free `uncld.dev` domain                   | Gateway API (`HTTPRoute`) or `Ingress` via the cluster's controller                             |
| Volumes                   | Docker volumes                                                              | PersistentVolumeClaims (needs a default StorageClass)                                           |
| Backups                   | Scheduled volume, PostgreSQL and MySQL/MariaDB backups to S3                | No                                                                                              |
| Environments              | Multiple environments, forks and pull request previews                      | Multiple environments and forks (one namespace each); no PR previews                            |
| Logs, terminal & DB query | Live logs, terminal, Postgres SQL/tables, roles and pooler                  | Live logs, terminal (`pods/exec`) and Postgres SQL/tables                                       |
| Monitoring                | GreptimeDB + Alloy deployed by Clowder (metrics, stored logs, HTTP traffic) | GreptimeDB + Alloy + kube-state-metrics via `clowder-components.yaml` (metrics and stored logs) |
| S3 buckets                | RustFS, Cloudflare R2, Hippius and Generic S3                               | RustFS, Cloudflare R2, Hippius and Generic S3                                                   |
| Sandboxes                 | SSH containers on cluster machines                                          | No                                                                                              |
| Import existing workloads | No                                                                          | Read-only workload cards on the canvas                                                          |

## How it works

Clowder does not keep SSH keys to your servers. On **Uncloud**, a small **sidecar** runs globally on every machine in your cluster and exposes the Uncloud API over HTTP. The Clowder dashboard connects to that sidecar to deploy services, stream logs and run jobs such as resource deployments. Long-running work (creating and initializing clusters, deploying resources) runs in a background worker backed by Postgres.

On **Kubernetes**, Clowder connects directly to your cluster's API server using a ServiceAccount token (either limited to specific namespaces or cluster-wide) without installing an agent or sidecar. Each project environment maps to one namespace, and monitoring is installed optionally via `clowder-components.yaml`.

To create an Uncloud cluster from the dashboard, Clowder generates a single-use SSH key for that server. Once you add its public key to the server, Clowder runs `uc machine init` over SSH, deploys the sidecar at `https://<server>:51443` with a self-signed certificate that Clowder generates and pins, and connects to it. No domain or certificate authority sits in between, so port 51443 only needs to be open to Clowder. The private key is deleted as soon as the cluster is ready. The server needs a root user or one with passwordless sudo.

Adding a machine to an Uncloud cluster works the same way: Clowder generates a single-use key for the new server and runs `uc machine add` over SSH, reaching the cluster through its sidecar rather than SSH on an existing machine. It then starts the sidecar, Caddy and monitoring on the new machine, points the cluster's `uncld.dev` domain at it when it's a public server, and deletes the key once it has joined. Machines talk to each other over WireGuard on UDP port 51820, so a host firewall such as firewalld must let in that port and traffic on Uncloud's `uncloud` interface. Removing a machine works like `uc machine rm`: its containers are removed and the server is reset so it can be added again. A machine that's down is only taken out of the cluster, so run `uncloud-uninstall` on it before adding it again. The machine Clowder connects through can't be removed.

Public servers also get a free `uncld.dev` domain for your apps, which needs ports 80 and 443 open to the internet. Servers on a private network get no public domain. The sidecar URL uses the address you enter, so give cloud servers a static IP (an Elastic IP on EC2) or a hostname.

## Getting Started

Clowder itself is installed on an [Uncloud](https://uncloud.run/) cluster. Once it is running, you can connect additional Uncloud or Kubernetes clusters from the dashboard.

### Prerequisites

- You need SSH access to a Linux server as `root` or as a user with passwordless sudo.
- For automatic public HTTPS (the default installer or Uncloud's free `uncld.dev` domain), the server must accept connections from the internet on ports `80` and `443`.
- For a private network (LAN) without public ports `80` and `443`, use a domain that resolves privately to the server's LAN IP and follow the [LAN installation steps](https://clowder.run/docs/self-hosting/install#running-on-a-private-network-lan).

Use the free domain that Uncloud provides or point your own domain to the server. A domain name is required; you cannot use a bare LAN IP address with the installer.

### Quick Install

Run this on your own computer, not on the server: Uncloud sets servers up over SSH and can't set up the machine it runs on yet. For a new cluster, your SSH key must already be authorized on the server.

```bash
curl -fsSL https://raw.githubusercontent.com/clowder-run/Clowder/master/scripts/install.sh | bash
```

The installer saves `compose.yml` and `.env` in the directory you select on your computer. It installs the [Uncloud CLI](https://uncloud.run/) on your computer if necessary. It creates a cluster on your server or uses an existing cluster. Then it deploys Clowder.

Open the HTTPS address that the installer shows. Create the first account to become the instance admin. Name your organization. Then enter the sidecar URL and token from the installer to connect your cluster.

### Manual install

If you already have an [Uncloud](https://uncloud.run/) cluster and the Uncloud CLI, you can also set Clowder up by hand:

1. **Download `compose.yml` and `.env.example`**

    ```bash
    APP_URL=clowder.example.com
    APP_SECRET=changeme                   # openssl rand -hex 32 # this is used to encrypt secrets, dont lose it
    POSTGRES_PASSWORD=changeme            # openssl rand -hex 32
    SIDECAR_TOKEN=changeme                # openssl rand -hex 32 # please remember this one you'll need to use it when adding your cluster
    CACHE_PASSWORD=changeme               # openssl rand -hex 32 # hex only, it goes into REDIS_URL
    APP_USE_INTERNAL_CACHE=false          # true adds a per-replica memory cache in front of Redis (single replica only)
    USE_INTERNAL_WORKER=true              # false only with the clowder-worker service in compose.yml enabled
    ```

2. **Start Clowder**

    ```bash
    uc deploy
    ```

3. Open `https://clowder.example` or whatever you set and follow the setup wizard: the first account becomes the instance admin, then you name your organization and connect your cluster (sidecar URL `http://sidecar.internal`, token is your `SIDECAR_TOKEN`). Enjoy :D

<!--## Project Structure

```bash
clowder/
├── apps/
│   ├── web/           # Dashboard + API (SvelteKit)
│   └── sidecar/       # Uncloud HTTP API, runs on every machine (Go)
├── packages/
│   ├── api/           # oRPC routers & business logic
│   ├── auth/          # Authentication configuration
│   ├── db/            # Database schema, queries & migrations (Drizzle)
│   ├── uncloud/       # TypeScript client for the sidecar
│   ├── workflows/     # Background jobs (cluster init, deployments)
│   └── config/        # Shared configuration
├── templates/         # One-click app templates
└── tests/             # TypeScript tests
```-->

## 📄 License

This project is licensed under the [Apache 2.0 License](LICENSE).

The icons in `apps/web/src/lib/lunicons` are from [Lunicons](https://lunicons.app) and are not covered by this project's license. You may use them as part of this project and its forks. To use them anywhere else, get a license at https://lunicons.app/license.

## Credits

Kudos to the contributors of [Coolify](https://coolify.io/) and [Dokploy](https://dokploy.com/), these 2 are the inspiration that Clowder is based on. Coolify's way of being more of a PaaS and Dokploy's of being closer to docker compose. The software Clowder uses [Uncloud](https://uncloud.run/). And Railway for letting me copy their ui lol, great platform if you dont want to manage your own infrastructure ♥️

## Sponsors

[![Greptile: The War on Bugs](https://www.greptile.com/badge.svg)](https://www.greptile.com/?utm_source=oss_badge&utm_medium=readme&utm_campaign=greptile_for_open_source)

## Screenshots

from my instance

<img width="2417" height="1359" alt="image" src="https://github.com/user-attachments/assets/9e810ca1-af84-4f38-91f9-3a3a05f8a8cd" />
<img width="2417" height="1351" alt="image" src="https://github.com/user-attachments/assets/8464bac8-202e-4861-85f3-5a2c6b74fcf6" />
<img width="2413" height="1356" alt="image" src="https://github.com/user-attachments/assets/92c0e2b5-294d-4138-9028-9569de29ab90" />
<img width="2422" height="1355" alt="image" src="https://github.com/user-attachments/assets/4bb8b34d-3de7-4317-b218-a13766d02bbd" />
<img width="2421" height="1354" alt="image" src="https://github.com/user-attachments/assets/dcf0ff9c-c50e-44bc-9c8d-301924bfb1d3" />
<img width="2415" height="1355" alt="image" src="https://github.com/user-attachments/assets/ce2ba6a4-1384-4797-b1bd-6443c3b35a1d" />
<img width="2418" height="1357" alt="image" src="https://github.com/user-attachments/assets/8ff236e6-f63b-4c09-82d4-a850af93915d" />

[and there's more...](https://github.com/clowder-run/Clowder#quick-install)

---

## Star History

<a href="https://www.star-history.com/#clowder-run/Clowder&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=clowder-run/Clowder&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=clowder-run/Clowder&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=clowder-run/Clowder&type=Date" />
 </picture>
</a>

<div align="center">
  <sub>Built with ❤️ by irazz</sub>
</div>
