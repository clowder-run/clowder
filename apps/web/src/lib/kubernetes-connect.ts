/**
 * One command that applies Clowder's ServiceAccount and prints what connecting needs, read from
 * the kubeconfig kubectl uses. The YAML rides in a heredoc, so the cluster never fetches it.
 * Values stay base64 and Clowder decodes them, so the command needs no `base64 -d`. Each step
 * runs only if the one before it worked, so a failed apply doesn't leave the wait spinning.
 * POSIX shells only (bash, zsh, sh): fish and PowerShell have no heredoc.
 */
export function connectCommand(serviceAccount: string) {
    return [
        "kubectl apply -f - <<'CLOWDER_YAML' &&",
        serviceAccount.trimEnd(),
        "CLOWDER_YAML",
        // The token controller fills the Secret a moment after it's created; past a minute, the
        // output just lacks the token, and the form says so.
        "n=0 && until kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}' | grep -q . || [ $((n += 1)) -gt 60 ]; do sleep 1; done &&",
        `echo "server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')" &&`,
        // `--flatten` inlines a CA the kubeconfig keeps in a file, as minikube's does.
        `echo "ca=$(kubectl config view --minify --flatten -o jsonpath='{.clusters[0].cluster.certificate-authority-data}')" &&`,
        `echo "token=$(kubectl -n clowder-system get secret clowder-token -o jsonpath='{.data.token}')"`,
    ].join("\n");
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
