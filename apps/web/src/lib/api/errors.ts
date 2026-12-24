import { ORPCError } from "@orpc/client";

/** The member's grants don't cover it, so there is nothing to show or ask for again. */
export function isForbidden(error: Error | null) {
    return error instanceof ORPCError && error.code === "FORBIDDEN";
}
