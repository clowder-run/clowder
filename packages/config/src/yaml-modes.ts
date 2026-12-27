import { isAlias, isMap, isScalar, isSeq, Scalar, visit, type Document, type YAMLMap } from "yaml";

/** Where Compose and Kubernetes list files: `configs`, `secrets`, and a volume's `items`. */
const FILE_LISTS = new Set(["configs", "secrets", "items"]);

/** Kubernetes volume sources, which set the mode of every file in them. */
const FILE_VOLUMES = new Set(["secret", "configMap", "projected", "downwardAPI"]);

/**
 * Compose and Kubernetes read `mode: 0644` as octal, while this library reads 644 and would write
 * that back, which they apply as 01204. Gives the modes of mounted files the value they have there,
 * written as `0o644`. Call it on any document that is written back or sent on.
 */
export function readOctalModes<Parsed extends Document>(document: Parsed) {
    const resolve = <Value>(node: Value) => (isAlias(node) ? node.resolve(document) : node);

    function readMode<Value>(node: Value, field: string, seen = new Set<YAMLMap>()) {
        const map = resolve(node);

        if (!isMap(map) || seen.has(map)) return;

        seen.add(map);

        for (const pair of map.items) {
            if (!isScalar(pair.key)) continue;

            if (pair.key.source === "<<") {
                const merged = resolve(pair.value);

                for (const source of isSeq(merged) ? merged.items : [merged])
                    readMode(source, field, seen);
            } else if (pair.key.value === field) {
                const mode = resolve(pair.value);

                // A string, quoted or tagged, is already octal to Compose.
                if (!isScalar(mode) || !Number.isInteger(mode.value)) continue;

                if (!/^0[0-7]+$/u.test(mode.source ?? "")) continue;

                const octal = mode === pair.value ? mode : new Scalar(mode.value);

                // An alias gets a value of its own: what it points at may be used elsewhere too.
                octal.value = Number.parseInt(mode.source ?? "", 8);
                octal.format = "OCT";
                pair.value = octal;
            }
        }
    }

    visit(document, {
        Pair(_, { key, value }) {
            if (!isScalar(key)) return;

            const name = String(key.value);

            if (FILE_LISTS.has(name)) {
                const list = resolve(value);

                for (const item of isSeq(list) ? list.items : []) readMode(item, "mode");
            } else if (name === "tmpfs") readMode(value, "mode");
            else if (FILE_VOLUMES.has(name)) readMode(value, "defaultMode");
        },
    });

    return document;
}
