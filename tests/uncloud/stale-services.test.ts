import { describe, expect, it } from "vite-plus/test";

import {
    reservedServices,
    snapshotServices,
    staleServices,
} from "../../packages/uncloud/src/stale-services";

const compose = (...names: string[]) =>
    `services:\n${names.map((name) => `  ${name}:\n    image: nginx\n`).join("")}`;

describe("snapshotServices", () => {
    it("names services the way that deploy prefixed them", () => {
        expect(
            snapshotServices({ spec: compose("web", "db"), prefix: "aaaa1111-bbbb2222" }),
        ).toEqual(["aaaa1111-bbbb2222-web", "aaaa1111-bbbb2222-db"]);
    });

    it("keeps names as written when prefixes were off, and has nothing for no snapshot", () => {
        expect(snapshotServices({ spec: compose("web"), prefix: "" })).toEqual(["web"]);
        expect(snapshotServices(undefined)).toEqual([]);
        expect(snapshotServices({ spec: "not: [valid", prefix: "" })).toEqual([]);
    });
});

describe("staleServices", () => {
    it("removes a renamed service and keeps the rest", () => {
        expect(staleServices(["p-web", "p-db"], ["p-app", "p-db"], [])).toEqual(["p-web"]);
    });

    it("removes a deleted service", () => {
        expect(staleServices(["p-web", "p-worker"], ["p-web"], [])).toEqual(["p-worker"]);
    });

    it("replaces every service when prefixes are turned on or off", () => {
        expect(staleServices(["web", "db"], ["p-web", "p-db"], [])).toEqual(["db", "web"]);
        expect(staleServices(["p-web", "p-db"], ["web", "db"], [])).toEqual(["p-db", "p-web"]);
    });

    it("never removes a name another resource runs, which prefixes off allow", () => {
        expect(staleServices(["redis", "web"], ["web"], ["redis"])).toEqual([]);
    });

    it("never removes Clowder's own services", () => {
        expect(
            staleServices(
                [
                    "sidecar",
                    "caddy",
                    "clowder-monitoring-greptimedb",
                    "clowder-backup-agent",
                    "clowder-monitoring-alloy",
                    "old",
                ],
                [],
                [],
            ),
        ).toEqual(["old"]);
    });

    it("lists each service once, however it was found", () => {
        expect(staleServices(["p-old", "p-old"], [], [])).toEqual(["p-old"]);
    });
});

describe("reservedServices", () => {
    it("has Clowder's services, each builder and each sandbox by exact name", () => {
        const reserved = reservedServices(
            [
                { slug: "builder-k3f9x2", settings: null },
                { slug: "plain-k3f9x2", settings: { prefixNames: false } },
            ],
            ["brave-otter"],
        );

        expect([...reserved].toSorted()).toEqual(
            [
                "sidecar",
                "caddy",
                "clowder-monitoring-greptimedb",
                "clowder-monitoring-alloy",
                "clowder-backup-agent",
                "builder-k3f9x2-buildkit",
                "buildkit",
                "sandbox-brave-otter",
            ].toSorted(),
        );
        // A user resource whose slug starts with `sandbox-`, or that has its own `buildkit`.
        expect(reserved.has("sandbox-app-k3f9x2-web")).toBe(false);
        expect(reserved.has("app-k3f9x2-buildkit")).toBe(false);
    });
});
