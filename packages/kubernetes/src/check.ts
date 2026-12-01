import * as v from "valibot";
import { KubernetesApiError, type KubernetesClient } from "./client";

// What Clowder needs to deploy, as checked when a cluster is added. `service-account.yaml` grants it.
const REQUIRED_ACCESS = [
    { verb: "create", group: "", resource: "namespaces" },
    { verb: "patch", group: "", resource: "namespaces" },
    { verb: "patch", group: "apps", resource: "deployments" },
    { verb: "delete", group: "apps", resource: "deployments" },
    { verb: "patch", group: "", resource: "services" },
    { verb: "patch", group: "", resource: "secrets" },
    { verb: "patch", group: "", resource: "persistentvolumeclaims" },
    { verb: "list", group: "", resource: "pods" },
    { verb: "get", group: "", resource: "pods", subresource: "log" },
    { verb: "patch", group: "gateway.networking.k8s.io", resource: "httproutes" },
];

const versionSchema = v.object({ gitVersion: v.string() });

const reviewSchema = v.object({ status: v.object({ allowed: v.boolean() }) });

export type ClusterCheck = {
    /** Kubernetes version, e.g. `v1.33.1+k3s1`. */
    version: string;
    /** Permissions the token lacks, e.g. `patch apps/deployments`; empty when it can deploy. */
    missing: string[];
    /** Whether the Gateway API is installed, which `HTTPRoute`s need. */
    gatewayApi: boolean;
};

/** Checks that the API server answers and that the token can do what Clowder needs. */
export async function checkCluster(
    client: KubernetesClient,
    signal?: AbortSignal,
): Promise<ClusterCheck> {
    const { gitVersion } = await client.json(versionSchema, "GET", "/version", { signal });

    const missing: string[] = [];

    for (const access of REQUIRED_ACCESS) {
        const { status } = await client.json(
            reviewSchema,
            "POST",
            "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews",
            {
                contentType: "application/json",
                body: JSON.stringify({
                    apiVersion: "authorization.k8s.io/v1",
                    kind: "SelfSubjectAccessReview",
                    spec: { resourceAttributes: access },
                }),
                signal,
            },
        );

        if (!status.allowed)
            missing.push(
                `${access.verb} ${access.group ? `${access.group}/` : ""}${access.resource}${access.subresource ? `/${access.subresource}` : ""}`,
            );
    }

    let gatewayApi = true;

    try {
        await client.send("GET", "/apis/gateway.networking.k8s.io/v1", { signal });
    } catch (error) {
        if (!(error instanceof KubernetesApiError && error.status === 404)) throw error;
        gatewayApi = false;
    }

    return { version: gitVersion, missing, gatewayApi };
}
