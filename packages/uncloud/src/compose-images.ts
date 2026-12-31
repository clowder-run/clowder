import { isMap, isScalar, parse } from "yaml";
import { parseComposeDocument } from "./compose-document";
import { isObject } from "./guards";

/**
 * The images written out in a Compose file, by service, with where. Left out: ones with a variable,
 * ones a service builds, and ones an anchor or a merge may share with another service.
 */
function writtenImages(compose: string) {
    const doc = parseComposeDocument(compose);
    const services = doc.errors.length ? undefined : doc.get("services", true);

    if (!isMap(services) || services.anchor) return [];

    return services.items.flatMap(({ key, value }) => {
        if (!isScalar(key) || !isMap(value) || value.anchor || value.has("build")) return [];

        const image = value.items.find((pair) => isScalar(pair.key) && pair.key.value === "image");
        const node = image?.value;

        if (!isScalar(node) || node.anchor || !node.range) return [];

        const text = String(node.value);
        const [start, end] = node.range;

        // Escapes or a folded line would make the text in the file differ from its value.
        if (text.includes("$") || !compose.slice(start, end).includes(text)) return [];

        return [{ service: String(key.value), image: text, start, end }];
    });
}

/** Each service's image, where the file says it in so many words. */
export function literalImages(compose: string) {
    return writtenImages(compose).map(({ service, image }) => ({ service, image }));
}

/** Policies that let a deploy pull. A variable may stand for `never`, so it isn't one. */
const PULLING = new Set(["undefined", "null", "always", "missing", "if_not_present"]);

/** The images `literalImages` finds that a deploy may pull, so without ones only the machine has. */
export function pullableImages(compose: string) {
    const config: unknown = parse(compose, { merge: true, maxAliasCount: 100 });
    const services = isObject(config) && isObject(config.services) ? config.services : {};

    return literalImages(compose).filter(({ service }) => {
        const definition = services[service];

        return !isObject(definition) || PULLING.has(String(definition.pull_policy));
    });
}

/** The services of `pulls` that `compose` still runs on the image they were staged for, and may pull. */
export function stagedPulls(
    compose: string | null,
    pulls: { service: string; from: string }[] | null | undefined,
) {
    if (!compose || !pulls?.length) return [];

    try {
        return pullableImages(compose).flatMap(({ service, image }) =>
            pulls.some((pull) => pull.service === service && pull.from === image) ? [service] : [],
        );
    } catch {
        // The canvas already says that it can't be read.
        return [];
    }
}

/** `compose` with `services` pulling their image even when the machine has one under its tag. */
export function withPulledImages(compose: string, services: string[]) {
    const doc = parseComposeDocument(compose);

    for (const service of services)
        if (isMap(doc.getIn(["services", service])))
            doc.setIn(["services", service, "pull_policy"], "always");

    return String(doc);
}

/** `compose` with `service`'s image changed from `from` to `to` and not a character more; null when it isn't `from`. */
export function replaceImage(compose: string, service: string, from: string, to: string) {
    const found = writtenImages(compose).find((entry) => entry.service === service);

    if (found?.image !== from) return null;

    const { start, end } = found;

    return `${compose.slice(0, start)}${compose.slice(start, end).replace(from, () => to)}${compose.slice(end)}`;
}
