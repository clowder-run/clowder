/**
 * One command that applies Clowder's ServiceAccount and prints what connecting needs, read from
 * the kubeconfig kubectl uses. The YAML rides in a heredoc, so the cluster never fetches it.
 * Values stay base64 and Clowder decodes them, so the command needs no `base64 -d`.
 */
export function connectCommand(serviceAccount: string) {
    return [
        "kubectl apply -f - <<'CLOWDER_YAML'",
        serviceAccount.trimEnd(),
        "CLOWDER_YAML",
        // The token controller fills the Secret a moment after it's created.
        "until kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}' | grep -q .; do sleep 1; done",
        `echo "server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')"`,
        `echo "ca=$(kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')"`,
        `echo "token=$(kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}')"`,
    ].join("\n");
}

export type ConnectValues = { server?: string; certificate?: string; token?: string };

function decode(value: string) {
    try {
        return atob(value.trim()).trim() || undefined;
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

        if (key === "ca") values.certificate = decode(value);

        if (key === "token") values.token = decode(value);
    }

    return values;
}

/** Whether the server is this machine's own address, which Clowder's worker can't reach. */
export function isLoopbackServer(server: string) {
    try {
        const { hostname } = new URL(server);

        return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.");
    } catch {
        return false;
    }
}
