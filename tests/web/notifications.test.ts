import { describe, expect, it } from "vite-plus/test";
import { explainedBy, resolvedClusterTitle } from "$lib/notifications";

const low = "web-2 is running low on disk on /: 90% or more is used";

describe("explaining a failure by its cluster", () => {
    it("only takes a full disk on the same cluster, low on disk", () => {
        const failure = { clusterId: "a", diskFull: true };

        expect(explainedBy(failure, [{ id: "a", issues: ["web-1 is down", low] }])).toBe("a");
        expect(explainedBy(failure, [{ id: "b", issues: [low] }])).toBeNull();
        expect(explainedBy(failure, [{ id: "a", issues: ["web-1 is down"] }])).toBeNull();
        expect(
            explainedBy({ ...failure, diskFull: false }, [{ id: "a", issues: [low] }]),
        ).toBeNull();
    });
});

it("words a cluster's problem as over", () => {
    expect(resolvedClusterTitle("hel", "unreachable", [])).toBe("hel was unreachable");
    expect(resolvedClusterTitle("hel", "degraded", [low])).toBe(
        "web-2 was running low on disk on /",
    );
    expect(resolvedClusterTitle("hel", "degraded", [low, "web-1 is down"])).toBe(
        "hel had 2 problems",
    );
});
