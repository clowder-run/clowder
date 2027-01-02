// The API's rule too (`namespaceName`).
const NAMESPACE = /^(?!kube-|clowder-)[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u;

// The API's limit too (`namespacesInput`).
export const MAX_NAMESPACES = 20;

/** The namespaces in comma- or space-separated text, and which of them Clowder can't use. */
export function parseNamespaces(text: string) {
    const names = [...new Set(text.split(/[\s,]+/u).filter(Boolean))];

    return { names, invalid: names.filter((name) => !NAMESPACE.test(name)) };
}

// Marks the RoleBindings that limit Clowder, so `connectCommand` finds those of an earlier run.
const LIMIT_LABEL = "clowder.run/limited";

/**
 * Gives Clowder its role in more namespaces, one per line. Only a RoleBinding it created gets the
 * label, never one of the same name that was there.
 */
export function bindNamespacesCommand(namespaces: string[]) {
    return namespaces
        .map(
            (namespace) =>
                `kubectl -n ${namespace} create rolebinding clowder --clusterrole=clowder --serviceaccount=clowder-system:clowder && kubectl -n ${namespace} label rolebinding clowder ${LIMIT_LABEL}=true`,
        )
        .join("\n");
}

export function unbindNamespacesCommand(namespaces: string[]) {
    return namespaces
        .map((namespace) => `kubectl -n ${namespace} delete rolebinding -l ${LIMIT_LABEL}=true`)
        .join("\n");
}

/**
 * `service-account.yaml` with its role bound in `namespaces` only, instead of cluster-wide. The role
 * only reads them: patching one would let the token lift its Pod Security level.
 */
export function limitServiceAccount(serviceAccount: string, namespaces: string[]) {
    return serviceAccount
        .replace("so it applies cluster-wide.", `so it's only bound in ${namespaces.join(", ")}.`)
        .replace("verbs: [get, create, patch]", "verbs: [get]")
        .split("\n---\n")
        .flatMap((document) =>
            document.includes("kind: ClusterRoleBinding")
                ? namespaces.map((namespace) =>
                      document
                          .replace("kind: ClusterRoleBinding", "kind: RoleBinding")
                          .replace(
                              "    name: clowder\n",
                              `$&    namespace: ${namespace}\n    labels:\n        ${LIMIT_LABEL}: "true"\n`,
                          ),
                  )
                : [document],
        )
        .join("\n---\n");
}

/**
 * One command that applies Clowder's ServiceAccount and prints what connecting needs, read from
 * the kubeconfig kubectl uses. The YAML rides in a heredoc, so the cluster never fetches it.
 * Values stay base64 and Clowder decodes them, so the command needs no `base64 -d`. Each step
 * runs only if the one before it worked, so a failed apply doesn't leave the wait spinning.
 * POSIX shells only (bash, zsh, sh): fish and PowerShell have no heredoc.
 * With `namespaces`, it creates any listed namespace that doesn't exist yet (without touching
 * existing ones or their labels) and takes away the others an earlier run gave.
 */
export function connectCommand(serviceAccount: string, namespaces: string[] = []) {
    return [
        // Grouped with `{ ...; }` so a failed create stops the `&&` chain instead of falling into
        // the next namespace's `||` branch. Checking first leaves existing namespaces untouched.
        ...namespaces.map(
            (namespace) =>
                `{ kubectl get namespace ${namespace} >/dev/null 2>&1 || kubectl create namespace ${namespace}; } &&`,
        ),
        "kubectl apply -f - <<'CLOWDER_YAML' &&",
        serviceAccount.trimEnd(),
        "CLOWDER_YAML",
        ...(namespaces.length
            ? [
                  `kubectl delete rolebinding -A -l ${LIMIT_LABEL}=true --field-selector=${namespaces.map((namespace) => `metadata.namespace!=${namespace}`).join(",")} &&`,
              ]
            : []),
        // The token controller fills the Secret a moment after it's created; past a minute, the
        // output just lacks the token, and the form says so.
        "n=0 && until kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}' | grep -q . || [ $((n += 1)) -gt 60 ]; do sleep 1; done &&",
        `echo "server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')" &&`,
        // `--flatten` inlines a CA the kubeconfig keeps in a file, as minikube's does.
        `echo "ca=$(kubectl config view --minify --flatten -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')" &&`,
        `echo "token=$(kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}')"`,
    ].join("\n");
}

export type ClusterAccess = "limited" | "all";

/**
 * The YAML, kubectl command and namespaces for connecting a cluster, or `null` when limited access
 * has no valid namespaces yet. Never returns the cluster-wide role unless `access` is `"all"`.
 */
export function kubernetesConnectPlan(
    serviceAccount: string,
    access: ClusterAccess,
    namespacesText: string,
) {
    if (access === "all") {
        return {
            yaml: serviceAccount,
            command: connectCommand(serviceAccount),
            namespaces: undefined,
        };
    }

    const { names, invalid } = parseNamespaces(namespacesText);

    if (names.length === 0 || names.length > MAX_NAMESPACES || invalid.length > 0) return null;

    const yaml = limitServiceAccount(serviceAccount, names);

    return {
        yaml,
        command: connectCommand(yaml, names),
        namespaces: names,
    };
}

export type ConnectValues = { server?: string; certificate?: string; token?: string };

// What a whole token and CA look like, so a value cut off by a wrapped line isn't filled in.
const TOKEN = /^[\w-]+\.[\w-]+\.[\w-]+$/u;

const CERTIFICATE = /^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/u;

function decode(value: string, whole: RegExp) {
    try {
        const decoded = atob(value.trim()).trim();

        return whole.test(decoded) ? decoded : undefined;
    } catch {
        return undefined;
    }
}

/** The values in `connectCommand`'s output, from text that may hold kubectl's other lines too. */
export function parseConnectOutput(text: string): ConnectValues {
    const values: ConnectValues = {};

    for (const line of text.split("\n")) {
        const [, key, value = ""] = /^(server|ca|token)=(.*)$/u.exec(line.trim()) ?? [];

        if (key === "server") values.server = value.trim() || undefined;

        // An empty `ca=` means a public CA signed the server's certificate, so it clears the field.
        if (key === "ca") values.certificate = value.trim() ? decode(value, CERTIFICATE) : "";

        if (key === "token") values.token = decode(value, TOKEN);
    }

    return values;
}

/** Whether the server is the kubectl machine's own address (k3d writes 0.0.0.0), which Clowder's worker can't reach. */
export function isLoopbackServer(server: string) {
    try {
        const { hostname } = new URL(server);

        return (
            ["localhost", "[::1]", "0.0.0.0"].includes(hostname) ||
            /^127(\.\d+){3}$/u.test(hostname)
        );
    } catch {
        return false;
    }
}
