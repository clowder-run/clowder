import { describe, expect, it } from "vite-plus/test";
import {
    ALL_PROJECTS,
    changeTargets,
    targetInput,
} from "../../apps/web/src/lib/components/settings/api-key-targets";

describe("API key targets", () => {
    it("replaces what a new pick conflicts with", () => {
        expect(changeTargets([ALL_PROJECTS], [ALL_PROJECTS, "a"])).toEqual(["a"]);
        expect(changeTargets(["a", "b/1"], ["a", "b/1", ALL_PROJECTS])).toEqual([ALL_PROJECTS]);
        expect(changeTargets(["a", "b"], ["a", "b", "a/1"])).toEqual(["b", "a/1"]);
        expect(changeTargets(["a/1", "a/2", "b/1"], ["a/1", "a/2", "b/1", "a"])).toEqual([
            "b/1",
            "a",
        ]);
        expect(changeTargets(["a/1"], ["a/1", "a/2"])).toEqual(["a/1", "a/2"]);
    });

    it("never widens access when the last target is removed", () => {
        expect(changeTargets(["a"], [])).toEqual([]);
        expect(targetInput([])).toBeNull();
    });

    it("groups environments by project", () => {
        expect(targetInput([ALL_PROJECTS])).toEqual({ scope: "all" });
        expect(targetInput(["a/1", "b", "a/2"])).toEqual({
            scope: "selected",
            projects: [
                { projectId: "a", environmentIds: ["1", "2"] },
                { projectId: "b", environmentIds: null },
            ],
        });
    });
});
