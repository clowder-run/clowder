import { ucClient } from "@clowder/uncloud";
import { expect, it } from "vite-plus/test";
import { deployCompose } from "../../packages/uncloud/src/deploy-compose";
import { dockerConfig, imageRegistries } from "../../packages/uncloud/src/registry-logins";

const encoded = Buffer.from("robot:s3cret").toString("base64");

const login = { registry: "registry-1.docker.io", username: "robot", password: "s3cret" };

it("names Docker Hub the way Docker does", () => {
    expect(JSON.parse(dockerConfig([login, { ...login, registry: "ghcr.io" }]))).toEqual({
        auths: {
            "https://index.docker.io/v1/": { auth: encoded },
            "registry-1.docker.io": { auth: encoded },
            "ghcr.io": { auth: encoded },
        },
    });
    expect(imageRegistries(["nginx", "ghcr.io/acme/app:1", "not an image"])).toEqual(
        new Set(["registry-1.docker.io", "ghcr.io", undefined]),
    );
});

it("sends logins to the sidecar in a header and masks them in the logs", async () => {
    const headers: (string | null)[] = [];

    const uc = ucClient("http://sidecar.test", {
        fetch: async (request) => {
            headers.push(request.headers.get("x-registry-config"));

            return new Response(
                `data: ${JSON.stringify({ type: "error", error: `denied s3cret ${encoded}` })}\n\n`,
                { headers: { "content-type": "text/event-stream" } },
            );
        },
    });

    const deploy = (logins: (typeof login)[]) =>
        deployCompose(
            uc,
            "services:\n  web:\n    image: nginx\n",
            new AbortController().signal,
            async () => {},
            undefined,
            [],
            undefined,
            false,
            logins,
        );

    await expect(deploy([login])).rejects.toThrow("denied [REDACTED] [REDACTED]");
    await expect(deploy([])).rejects.toThrow();
    expect(headers).toEqual([Buffer.from(dockerConfig([login])).toString("base64"), null]);
});
