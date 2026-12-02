import YAML from "yaml";

/** The image's last path segment as a Compose service name: `ghcr.io/org/my_app:1` is `my_app`. */
export function imageServiceName(image: string) {
    const repository =
        image
            .split("@")[0]
            ?.replace(/:[^/]*$/u, "")
            .split("/")
            .at(-1) ?? "";

    const name = repository
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/gu, "-")
        .replace(/^[^a-z0-9]+/u, "");

    return name || "app";
}

/** A one-service Compose draft running `image`. */
export function imageCompose(image: string) {
    return YAML.stringify({ services: { [imageServiceName(image)]: { image } } });
}

/** The image's name as a Kubernetes object name: lowercase letters, digits and dashes, from a letter. */
export function imageObjectName(image: string) {
    const name = imageServiceName(image)
        .replace(/[^a-z0-9-]+/gu, "-")
        .replace(/^[^a-z]+/u, "")
        .slice(0, 63)
        .replace(/-+$/u, "");

    return name || "app";
}

/** Where an HTTPRoute sends a public hostname: through an existing Gateway, since Clowder installs none. */
export type ImageRoute = { hostname: string; gateway: string; gatewayNamespace: string };

/**
 * Manifests running `image` as a Deployment named `name`, with a Service when it listens on `port`
 * and an HTTPRoute to that Service when it has a `route`.
 */
export function imageManifests(
    image: string,
    name: string,
    port: number | null,
    route: ImageRoute | null,
) {
    const labels = { app: name };

    const deployment = {
        apiVersion: "apps/v1",
        kind: "Deployment",
        metadata: { name },
        spec: {
            replicas: 1,
            selector: { matchLabels: labels },
            template: {
                metadata: { labels },
                spec: {
                    containers: [
                        { name, image, ...(port !== null && { ports: [{ containerPort: port }] }) },
                    ],
                },
            },
        },
    };

    const service = port !== null && {
        apiVersion: "v1",
        kind: "Service",
        metadata: { name },
        spec: { selector: labels, ports: [{ port, targetPort: port }] },
    };

    const httpRoute = port !== null &&
        route && {
            apiVersion: "gateway.networking.k8s.io/v1",
            kind: "HTTPRoute",
            metadata: { name },
            spec: {
                parentRefs: [{ name: route.gateway, namespace: route.gatewayNamespace }],
                hostnames: [route.hostname],
                rules: [{ backendRefs: [{ name, port }] }],
            },
        };

    return (
        [deployment, service, httpRoute]
            // Without aliasDuplicateObjects the shared `labels` would come out as `&a1` / `*a1`.
            .flatMap((object) =>
                object ? [YAML.stringify(object, { aliasDuplicateObjects: false })] : [],
            )
            .join("---\n")
    );
}
