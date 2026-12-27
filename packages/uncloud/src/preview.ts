import { isMap, isScalar, isSeq } from "yaml";
import { parseComposeDocument } from "./compose-document";
import { expandAliases, serviceVariable } from "./compose";
import { unpinVolumeNames } from "./compose-move";

// The container port and protocol of an HTTP `x-ports` entry, after any hostname:
// `app.example.com:8080/https`, `${HOST:-a.com}:${PORT:-80}` or `8080`.
const HTTP_PORT = /(?:^|:)((?:\d+|\$\w+|\$\{\w+(?:[^{}]|\$\{[^{}]*\})*\})(?:\/https?)?)$/u;

// `{{upstreams 8080}}` is the service's own port; one with a name is another service's.
const CADDY_UPSTREAM = /\{\{\s*upstreams\s+(\d+)\s*\}\}/gu;

/**
 * What a pull request's preview runs of a Compose file: everything that would collide with the
 * environment it was forked from is gone. HTTP ports move to hostnames of their own under the
 * cluster's domain, and so does a port only a custom Caddy config served. Host ports and Caddy
 * configs are left out, and volumes lose their pinned names. External volumes stay shared.
 */
export function previewCompose(compose: string) {
    const unpinned = unpinVolumeNames(compose);
    const doc = parseComposeDocument(unpinned);

    // Whoever deploys it reports what's wrong with it.
    if (doc.errors.length || !expandAliases(doc)) return compose;

    const services = doc.get("services", true);

    if (!isMap(services)) return compose;

    // Every hostname's first part, less the resource's prefix: a service's first port has its name.
    const taken = new Set(services.items.map(({ key }) => String(key)));
    let changed = false;

    for (const { key, value: service } of services.items) {
        if (!isScalar(key) || !isMap(service)) continue;

        // A Caddy config is a service's only way in, so what it proxies to the service becomes a port.
        const proxied = String(service.get("x-caddy") ?? "").matchAll(CADDY_UPSTREAM);

        if (!service.has("x-ports")) {
            const entries = Array.from(proxied, ([, port]) => `${port}/https`);

            if (entries.length) service.set("x-ports", doc.createNode(entries));
        }

        for (const name of ["ports", "x-caddy"]) if (service.delete(name)) changed = true;

        const ports = service.get("x-ports", true);

        if (!isSeq(ports)) continue;

        const published = new Set(
            ports.items.flatMap((item) => {
                const text = isScalar(item) ? String(item.value).trim() : "";

                return HTTP_PORT.exec(text)?.[1] ?? [];
            }),
        );

        const name = `\${${serviceVariable(String(key.value))}_SERVICE_NAME}`;

        // Named in full rather than left to Uncloud, so `<SERVICE>_PUBLIC_DOMAIN` has a value and
        // ports after the first don't share its hostname.
        const entries = [...published].map((port, index) => {
            let number = index + 1;

            while (index && taken.has(`${String(key.value)}-p${number}`)) number++;

            const suffix = index ? `-p${number}` : "";

            taken.add(`${String(key.value)}${suffix}`);

            return `${name}${suffix}.\${CLOWDER_DOMAIN}:${port}`;
        });

        service.set("x-ports", doc.createNode(entries));
        changed = true;
    }

    return changed ? doc.toString() : unpinned;
}
