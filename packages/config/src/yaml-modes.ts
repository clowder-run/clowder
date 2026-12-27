import { isScalar, visit, type Document } from "yaml";

/**
 * Compose and Kubernetes read `mode: 0644` as octal, while this library reads 644 and would write
 * that back, which they apply as 01204. Gives such file modes the value they have there, written
 * as `0o644`. Call it on any document that is written back or sent on.
 */
export function readOctalModes<Parsed extends Document>(document: Parsed) {
    visit(document, {
        Pair(_, { key, value }) {
            if (!isScalar(key) || (key.value !== "mode" && key.value !== "defaultMode")) return;

            if (!isScalar(value) || value.type !== "PLAIN") return;

            if (!/^0[0-7]+$/u.test(value.source ?? "")) return;

            value.value = Number.parseInt(value.source ?? "", 8);
            value.format = "OCT";
        },
    });

    return document;
}
