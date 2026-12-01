# @clowder/kubernetes

Everything server-side Clowder does with Kubernetes clusters: the API client, checking a cluster,
applying a resource's manifests, pruning, rollouts and pod logs. It's the Kubernetes counterpart of
`@clowder/uncloud`, and `@clowder/workflows` picks between them by `clusters.kind`.

Server-side only: the ServiceAccount token can change the whole cluster.

## How Clowder talks to a cluster

- **Credentials:** API server URL, its CA, and a ServiceAccount token (`KubernetesCredentials`).
  Kubeconfigs aren't accepted: EKS and GKE ones run exec plugins (`aws eks get-token`,
  `gke-gcloud-auth-plugin`) that the worker can't.
- **`service-account.yaml`** is what users apply to get that token. Its ClusterRole covers the
  kinds Clowder deploys. Kubernetes can't scope a ClusterRole to a namespace prefix, so it applies
  cluster-wide.
- **Plain HTTPS** through undici, with the CA pool shared with `@clowder/uncloud`
  (`@clowder/config/pinned-agent`). There's no `@kubernetes/client-node`: server-side apply,
  watches and logs are ordinary requests; only exec needs a websocket, and that isn't used yet.

## Deploying (`deploy.ts`)

`deployToKubernetes(attempt, client, namespace)` takes the same `DeploymentAttempt`
as the Uncloud deploy:

1. **Check:** `parseManifests` (multi-document YAML; no lists, `generateName` or duplicates), then
   `prepareObjects`, which puts every object in the project's namespace (`clowder-<project id>`) and
   labels it and its pod template with `clowder.run/resource`. Discovery resolves each kind, so CRDs
   work, and rejects unknown and cluster-scoped kinds before anything is applied.
2. **Own:** takes `object:<ns>/<plural>/<name>` locks, creates the namespace, and refuses objects
   that belong to another resource or weren't made by Clowder.
3. **Prune:** deletes this resource's labelled objects that the manifests no longer have, across
   every kind the cluster serves, so whatever a failed deploy left behind is found too. Only
   objects Clowder applied count (their `managedFields` name the `clowder` apply manager), so
   children controllers made from them, like a Deployment's ReplicaSets and pods, are left alone. Each deletion is in the
   foreground and waited for, so old pods have stopped before their replacement starts.
   PersistentVolumeClaims are kept, like Uncloud volumes.
4. **Apply:** server-side apply with field manager `clowder` (`force=true`, so hand edits are
   taken back).
5. **Roll out:** polls Deployments, StatefulSets and DaemonSets until ready (`kubectl rollout status`
   rules), a Deployment's progress deadline, or 10 minutes. A failure names the pods' reasons
   (`ImagePullBackOff`, `Unschedulable`, ...).

Failures the user can fix throw `DeploymentError` after logging them.

`removeFromKubernetes(client, removed)` deletes removed resources' objects the same way pruning finds
them, without waiting for them to go, and keeps their PersistentVolumeClaims.

## Layout

| File                   | Purpose                                                                |
| ---------------------- | ---------------------------------------------------------------------- |
| `client.ts`            | `kubernetesClient()`, `KubernetesApiError`                             |
| `manifests.ts`         | Parsing, namespace and labels, `projectNamespace()`                    |
| `apply.ts`             | Discovery, server-side apply, ownership, listing and deleting by label |
| `rollout.ts`           | `rolloutState()`, `waitForRollout()`                                   |
| `pods.ts`              | A resource's pods, why they aren't running, `podLogLines()`            |
| `check.ts`             | `checkCluster()`: version, missing permissions, Gateway API            |
| `deploy.ts`            | `deployToKubernetes()`, `removeFromKubernetes()`                       |
| `service-account.yaml` | The ServiceAccount, token and ClusterRole users apply                  |

## Tests

`tests/kubernetes/` in the repository. `manifests.test.ts` is pure; `cluster.test.ts` starts a real
k3s container (Docker, privileged) and applies `service-account.yaml` to get its token.
