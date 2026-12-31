import YAML, { isAlias, isMap, isNode, isScalar } from "yaml";
import { parseComposeDocument } from "./compose-document";

// Edits to a service's Compose from its settings: update order, replicas, CPU and memory limits.

/** Uncloud's `deploy.update_config.order`; null leaves the choice to Uncloud. */
export type UpdateOrder = "start-first" | "stop-first";

function openService(composeText: string, service: string) {
    const doc = parseComposeDocument(composeText);

    if (doc.errors.length > 0) throw new Error("Invalid compose YAML");

    if (!isMap(doc.getIn(["services", service], true)))
        throw new Error(`Compose has no service "${service}"`);

    return doc;
}

/** Deletes `path`, then each of its parents up to `deploy` once that leaves them empty. */
function deleteDeployKey(doc: YAML.Document, path: string[]) {
    doc.deleteIn(path);

    for (let end = path.length - 1; end >= 3; end--) {
        const node = doc.getIn(path.slice(0, end), true);

        if (isMap(node) && node.items.length === 0) doc.deleteIn(path.slice(0, end));
    }
}

function openDocument(composeText: string, service: string) {
    const doc = openService(composeText, service);

    return { doc, path: ["services", service, "deploy", "update_config", "order"] };
}

/** The service's update order. Throws on invalid YAML or a missing service. */
export function serviceUpdateOrder(composeText: string, service: string): UpdateOrder | null {
    const { doc, path } = openDocument(composeText, service);
    const order = doc.getIn(path);

    return order === "start-first" || order === "stop-first" ? order : null;
}

/** Set or clear the update order, dropping `update_config` and `deploy` once empty. */
export function setServiceUpdateOrder(
    composeText: string,
    service: string,
    order: UpdateOrder | null,
): string {
    const { doc, path } = openDocument(composeText, service);

    if (order) {
        doc.setIn(path, order);

        return doc.toString();
    }

    deleteDeployKey(doc, path);

    return doc.toString();
}

/** Whether the map at `path` pulls keys in from a YAML anchor with `<<: *name`. */
function hasMergeKey(doc: YAML.Document, path: string[]) {
    const node = doc.getIn(path, true);

    return isMap(node) && node.items.some((pair) => isScalar(pair.key) && pair.key.value === "<<");
}

/**
 * The service's `deploy.replicas`, 1 when unset. Null when Clowder can't edit it here: a global
 * service; a count written as a variable, which a number typed over it would silently drop; or a
 * service or `deploy` with a merge key, whose anchor may set replicas (or the whole `deploy`,
 * which a `deploy` written here would replace, since merges are shallow).
 */
export function serviceReplicas(composeText: string, service: string): number | null {
    const doc = openService(composeText, service);

    if (
        hasMergeKey(doc, ["services", service]) ||
        hasMergeKey(doc, ["services", service, "deploy"]) ||
        doc.getIn(["services", service, "deploy", "mode"]) === "global"
    )
        return null;

    const replicas = doc.getIn(["services", service, "deploy", "replicas"]) ?? 1;

    return Number.isInteger(replicas) ? Number(replicas) : null;
}

/** Set the service's replicas; 1 drops the key, and `deploy` once that leaves it empty. */
export function setServiceReplicas(composeText: string, service: string, replicas: number): string {
    const doc = openService(composeText, service);
    const path = ["services", service, "deploy", "replicas"];

    if (replicas > 1) doc.setIn(path, replicas);
    else deleteDeployKey(doc, path);

    return doc.toString();
}

/** CPU cores and memory a service may use, as written in Compose; empty without a limit. */
export type ServiceLimits = { cpus: string; memory: string };

/** Where Compose keeps each limit: Uncloud reads the one under `deploy` before the short one. */
function limitPaths(
    service: string,
): { key: keyof ServiceLimits; long: string[]; short: string[] }[] {
    const root = ["services", service];
    const limits = [...root, "deploy", "resources", "limits"];

    return [
        { key: "cpus", long: [...limits, "cpus"], short: [...root, "cpus"] },
        { key: "memory", long: [...limits, "memory"], short: [...root, "mem_limit"] },
    ];
}

/**
 * The service's CPU and memory limits. Null when Clowder can't edit them here: one is written as a
 * variable, or an anchor, alias or merge key may share them with another service.
 */
export function serviceLimits(composeText: string, service: string): ServiceLimits | null {
    const doc = openService(composeText, service);
    const limits: ServiceLimits = { cpus: "", memory: "" };

    for (const { key, long, short } of limitPaths(service)) {
        // From the service down to the limit, plus its short form.
        const nodes = [short, ...[2, 3, 4, 5, 6].map((depth) => long.slice(0, depth))];

        for (const path of nodes) {
            const node = doc.getIn(path, true);

            if (isAlias(node) || (isNode(node) && node.anchor) || hasMergeKey(doc, path))
                return null;
        }

        const values = [doc.getIn(long), doc.getIn(short)];

        // Even the one that loses: saving would drop it.
        if (values.some((value) => String(value).includes("$"))) return null;

        limits[key] = String(values[0] ?? values[1] ?? "");
    }

    return limits;
}

/** Set the service's limits where they already are, else as `cpus` and `mem_limit`; empty drops one. */
export function setServiceLimits(
    composeText: string,
    service: string,
    limits: ServiceLimits,
): string {
    const doc = openService(composeText, service);

    for (const { key, long, short } of limitPaths(service)) {
        const value = key === "cpus" ? Number(limits.cpus) : limits.memory;
        const inDeploy = doc.hasIn(long);

        // Compose refuses a file whose two places disagree, so only one stays.
        if (!value || inDeploy) doc.deleteIn(short);

        if (value) doc.setIn(inDeploy ? long : short, value);
        else if (inDeploy) deleteDeployKey(doc, long);
    }

    return doc.toString();
}
