import { describe, expect, it } from "vite-plus/test";
import * as v from "valibot";
import {
    isCurrent,
    podReason,
    podRequest,
    podState,
    quantity,
} from "../../packages/kubernetes/src/inventory";
import { podListSchema, type Pod } from "../../packages/kubernetes/src/pods";

function pod(fields: Partial<Record<"metadata" | "spec" | "status", object>>): Pod {
    const item = { ...fields, metadata: { name: "web", uid: "1", ...fields.metadata } };

    return v.parse(podListSchema, { items: [item] }).items[0]!;
}

const cpu = (request: string) => ({ resources: { requests: { cpu: request } } });

describe("Kubernetes inventory", () => {
    it.each([
        ["4", 4],
        ["250m", 0.25],
        ["500e-3", 0.5],
        ["129e6", 129e6],
        ["1E", 1e18],
        ["1.5Gi", 1.5 * 2 ** 30],
        ["lots", 0],
    ])("reads the quantity %s", (value, expected) => {
        expect(quantity(value)).toBeCloseTo(expected);
    });

    it("counts what the scheduler reserves for a pod", () => {
        const containers = [{ name: "app", ...cpu("100m") }];

        expect(podRequest(pod({ spec: { containers, initContainers: [cpu("1")] } }), "cpu")).toBe(
            1,
        );

        const sidecar = { restartPolicy: "Always", ...cpu("200m") };

        const beside = {
            containers,
            initContainers: [sidecar, cpu("1")],
            overhead: { cpu: "50m" },
        };

        expect(podRequest(pod({ spec: beside }), "cpu")).toBeCloseTo(1.25);
        expect(
            podRequest(pod({ spec: { containers, initContainers: [sidecar] } }), "cpu"),
        ).toBeCloseTo(0.3);
        expect(podRequest(pod({ spec: { containers, ...cpu("2") } }), "cpu")).toBe(2);
    });

    it("names the failure over another container's ordinary start, and its message only with values", () => {
        const stuck = pod({
            status: {
                phase: "Pending",
                containerStatuses: [
                    { state: { waiting: { reason: "ContainerCreating" } } },
                    { state: { waiting: { reason: "ImagePullBackOff", message: "shop:hunter2" } } },
                ],
            },
        });

        expect(podState(stuck)).toBe("failing");
        expect(podReason(stuck, true)).toBe("ImagePullBackOff (shop:hunter2)");
        expect(podReason(stuck, false)).toBe("ImagePullBackOff");
    });

    it("fails a running pod whose container exited with an error, not one that completed", () => {
        const exited = (exitCode: number) =>
            pod({
                status: {
                    phase: "Running",
                    containerStatuses: [
                        { state: { running: {} } },
                        { state: { terminated: { exitCode } } },
                    ],
                },
            });

        expect(podState(exited(0))).toBe("running");
        expect(podState(exited(3))).toBe("failing");
        expect(podReason(exited(3), true)).toBe("Exit code 3");
    });

    it("keeps an evicted pod nothing replaces, not one with an owner or shutting down", () => {
        const status = { phase: "Failed", reason: "Evicted" };
        const evicted = pod({ status });

        expect(isCurrent(evicted)).toBe(true);
        expect(podReason(evicted, false)).toBe("Evicted");
        expect(isCurrent(pod({ status, metadata: { ownerReferences: [{ kind: "Job" }] } }))).toBe(
            false,
        );
        expect(isCurrent(pod({ metadata: { deletionTimestamp: "2026-01-01T00:00:00Z" } }))).toBe(
            false,
        );
    });
});
