import { explainFailure } from "@clowder/workflows/explain-failure";
import { describe, expect, it } from "vite-plus/test";

describe("explaining a failed deployment", () => {
    // What Docker, BuildKit, Uncloud and Kubernetes really print.
    it.each([
        [
            'failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 137',
            "The build ran out of memory.",
        ],
        [
            "failed to solve: alpine:nope999: failed to resolve source metadata for docker.io/library/alpine:nope999: docker.io/library/alpine:nope999: not found",
            "doesn't have this image or tag",
        ],
        [
            "failed to solve: nope/nope:1: failed to resolve source metadata for docker.io/nope/nope:1: pull access denied, repository does not exist or may require authorization: server message: insufficient_scope: authorization failed",
            "it's private",
        ],
        [
            'failed to solve: failed to compute cache key: failed to calculate checksum of ref n4k7::mj7e: "/missing.txt": not found',
            "isn't in the build context",
        ],
        [
            "driver failed programming external connectivity on endpoint web: Bind for 0.0.0.0:8080 failed: port is already allocated",
            "already uses a port",
        ],
        ["toomanyrequests: You have reached your unauthenticated pull rate limit.", "rate limit"],
        [
            "container 'web/web-x1' failed to become healthy: container is restarting after monitor period (5s): exit_code=1",
            "starts and stops again",
        ],
        [
            "container 'web/web-x1' failed to become healthy: container is restarting after monitor period (5s): exit_code=137",
            "killed soon after it started",
        ],
        [
            "container 'web/web-x1' failed to become healthy: context deadline exceeded",
            "health check didn't pass",
        ],
        [
            "pre-deploy hook container 'web-hook' failed with exit code: 1. See its logs",
            "pre-deploy command failed",
        ],
        ["write /var/lib/docker/tmp: no space left on device", "out of disk space"],
        [
            "Deployment/web didn't roll out: web-1: ImagePullBackOff (toomanyrequests: rate limit)",
            "rate limit",
        ],
        [
            "Deployment/web didn't roll out: 0/3 nodes are available: 3 Insufficient memory.",
            "enough free capacity",
        ],
    ])("explains %s", (error, cause) => {
        expect(explainFailure(error)?.cause).toContain(cause);
    });

    it.each([
        ["pull access denied for shop/app", "login in the organization's settings"],
        [
            "failed to solve: shop/base:1: failed to resolve source metadata for docker.io/shop/base:1: pull access denied",
            "login in the organization's settings",
        ],
        [
            "Deployment/web didn't roll out: web-1: ImagePullBackOff (manifest unknown)",
            "imagePullSecrets",
        ],
    ])("says where a private image needs signing in: %s", (error, fix) => {
        expect(explainFailure(error)?.fix).toContain(fix);
    });

    it.each([
        null,
        "Lost the connection to the builder. Deploy again to retry.",
        "Couldn't prepare namespace shop: Unauthorized",
        "sh: ./build.sh: Permission denied",
        "Required variable DATABASE_URL is missing a value. Set it in the resource's Variables.",
        "service not found",
    ])("leaves %s alone", (error) => {
        expect(explainFailure(error, ["npm error Missing script: build"])).toBeNull();
    });

    it("finds a failed build's reason in its log, the last one first", () => {
        const error =
            'failed to solve: process "/bin/sh -c npm run build" did not complete successfully: exit code: 1';

        expect(explainFailure(error)).toBeNull();
        expect(
            explainFailure(error, [
                "getaddrinfo EAI_AGAIN registry.npmjs.org",
                'npm error Missing script: "build"',
                "npm error A complete log of this run can be found in /root/.npm",
            ])?.cause,
        ).toContain("package.json doesn't have");
    });

    it("falls back to the exit code when the log doesn't say more", () => {
        const error =
            'failed to solve: process "/bin/sh -c vite build" did not complete successfully: exit code: 127';

        expect(explainFailure(error, ["/bin/sh: vite: not found"])?.cause).toContain(
            "isn't installed",
        );
    });
});
