import { describe, expect, it } from "vite-plus/test";

import {
    serviceReplicas,
    serviceUpdateOrder,
    setServiceReplicas,
    setServiceUpdateOrder,
} from "../../packages/uncloud/src/update-order";

const compose = `services:
  db:
    image: mariadb:10.11
    # keep one replica
    deploy:
      replicas: 1
`;

const bare = `services:
  cache:
    image: redis
`;

describe("setServiceUpdateOrder", () => {
    it("adds the order under deploy.update_config, keeping comments and siblings", () => {
        const next = setServiceUpdateOrder(compose, "db", "stop-first");

        expect(serviceUpdateOrder(next, "db")).toBe("stop-first");
        expect(next).toContain("# keep one replica");
        expect(next).toContain(
            "    deploy:\n      replicas: 1\n      update_config:\n        order: stop-first\n",
        );
    });

    it("drops update_config and deploy once clearing leaves them empty", () => {
        const set = setServiceUpdateOrder(bare, "cache", "start-first");

        expect(setServiceUpdateOrder(set, "cache", null)).toBe(bare);
        expect(serviceUpdateOrder(bare, "cache")).toBeNull();
    });

    it("keeps deploy when it holds other keys", () => {
        const set = setServiceUpdateOrder(compose, "db", "stop-first");

        expect(setServiceUpdateOrder(set, "db", null)).toBe(compose);
    });

    it("rejects a Compose file without a service", () => {
        expect(() => setServiceUpdateOrder("services: {}\n", "db", "stop-first")).toThrow(
            /no service/u,
        );
    });
});

describe("serviceUpdateOrder with several services", () => {
    it("reads and writes only the named service", () => {
        const grouped = `${bare.trimEnd()}\n  db:\n    image: postgres\n`;
        const next = setServiceUpdateOrder(grouped, "db", "stop-first");

        expect(serviceUpdateOrder(next, "db")).toBe("stop-first");
        expect(serviceUpdateOrder(next, "cache")).toBeNull();
    });
});

describe("setServiceReplicas", () => {
    it("sets replicas under deploy, keeping comments, and drops deploy again at one", () => {
        const scaled = setServiceReplicas(bare, "cache", 4);

        expect(serviceReplicas(scaled, "cache")).toBe(4);
        expect(scaled).toContain("    deploy:\n      replicas: 4\n");
        expect(setServiceReplicas(scaled, "cache", 1)).toBe(bare);
        expect(setServiceReplicas(compose, "db", 3)).toContain("# keep one replica");
    });

    it("keeps deploy when it holds other keys", () => {
        const ordered = setServiceUpdateOrder(bare, "cache", "stop-first");

        expect(
            serviceUpdateOrder(
                setServiceReplicas(setServiceReplicas(ordered, "cache", 2), "cache", 1),
                "cache",
            ),
        ).toBe("stop-first");
    });

    it("leaves global services, variable counts and merged deploy blocks alone", () => {
        expect(serviceReplicas(bare, "cache")).toBe(1);
        expect(
            serviceReplicas(
                "x-deploy: &deploy\n  replicas: 6\nservices:\n  web:\n    deploy:\n      <<: *deploy\n      replicas: 3\n",
                "web",
            ),
        ).toBeNull();
        expect(
            serviceReplicas(
                "x-base: &base\n  deploy:\n    replicas: 6\nservices:\n  web:\n    <<: *base\n",
                "web",
            ),
        ).toBeNull();
        expect(
            serviceReplicas("services:\n  web:\n    deploy:\n      mode: global\n", "web"),
        ).toBeNull();
        expect(
            serviceReplicas("services:\n  web:\n    deploy:\n      replicas: ${N:-2}\n", "web"),
        ).toBeNull();
    });
});
