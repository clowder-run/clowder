import type { KubernetesClient } from "./client";
import template from "./components.yaml?raw";

// The components YAML's GreptimeDB, which Clowder reaches through the API server (`services/proxy`).
const GREPTIME = "/api/v1/namespaces/clowder-system/services/greptime:4000/proxy";

// Like the sidecar's relay on Uncloud, which reads at most this much of a service's answer.
const MAX_BODY = 1024 * 1024;

/** The components YAML for one cluster, with its GreptimeDB password and ID filled in. */
export function renderComponents(clusterId: string, password: string) {
    return template
        .replaceAll("${CUSTOMER_ID}", clusterId)
        .replaceAll("${GREPTIME_PASSWORD}", password);
}

/** GreptimeDB's HTTP API in `clowder-system`, through the API server's service proxy. */
export function greptimeProxy(client: KubernetesClient) {
    return async (
        path: string,
        form: URLSearchParams,
        authorization: string,
        signal: AbortSignal,
    ) => {
        const response = await client.request("POST", `${GREPTIME}${path}`, {
            body: form.toString(),
            contentType: "application/x-www-form-urlencoded",
            // The API server drops `authorization` once it has authenticated Clowder.
            headers: { "x-greptime-auth": authorization },
            signal,
        });

        const chunks: Uint8Array[] = [];
        let size = 0;
        let truncated = false;

        for await (const chunk of response.body ?? []) {
            size += chunk.byteLength;
            truncated = size > MAX_BODY;

            // Leaving the loop cancels the rest of the body.
            if (truncated) break;
            chunks.push(chunk);
        }

        return {
            status: response.status,
            body: truncated ? "" : Buffer.concat(chunks).toString("utf8"),
            truncated,
        };
    };
}
