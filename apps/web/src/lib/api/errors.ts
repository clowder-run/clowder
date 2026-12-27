import { ORPCError } from "@orpc/client";
import * as v from "valibot";

const invalidInput = v.object({
    issues: v.pipe(
        v.array(
            v.object({
                message: v.string(),
                path: v.optional(
                    v.array(
                        v.union([
                            v.string(),
                            v.number(),
                            v.pipe(
                                v.object({ key: v.union([v.string(), v.number()]) }),
                                v.transform(({ key }) => key),
                            ),
                        ]),
                    ),
                    [],
                ),
            }),
        ),
        v.minLength(1),
    ),
});

/**
 * oRPC answers every rejected input with "Input validation failed" and keeps the reason in `data`.
 * This puts the reason in the message, which is what the UI shows.
 */
export function explainInvalidInput<Failure>(error: Failure) {
    if (!(error instanceof ORPCError) || error.code !== "BAD_REQUEST") return error;

    const parsed = v.safeParse(invalidInput, error.data);

    if (!parsed.success) return error;

    const reasons = parsed.output.issues.map(({ message, path }) =>
        // Valibot's own messages all start like this and don't say which field they are about.
        message.startsWith("Invalid ") && path.length > 0
            ? `${path.join(".")}: ${message}.`
            : message,
    );

    return new ORPCError(error.code, {
        message: [...new Set(reasons)].join(" "),
        data: error.data,
        cause: error,
    });
}

/** The member's grants don't cover it, so there is nothing to show or ask for again. */
export function isForbidden(error: Error | null) {
    return error instanceof ORPCError && error.code === "FORBIDDEN";
}
