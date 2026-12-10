import { createServer } from "node:net";
import { expect, it } from "vite-plus/test";
import { KubernetesApiError, kubernetesClient } from "../../packages/kubernetes/src/client";

it("says which API server it can't reach and why, instead of undici's bare 'fetch failed'", async () => {
    // A port that was just free: nothing listens on it.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = address && address instanceof Object ? address.port : 0;
    await new Promise((resolve) => server.close(resolve));

    const client = kubernetesClient({
        server: `https://127.0.0.1:${port}`,
        token: "t",
        certificate: null,
    });

    const failure = client.send("GET", "/version");

    await expect(failure).rejects.toBeInstanceOf(KubernetesApiError);
    await expect(failure).rejects.toThrow(
        `Can't reach the API server at 127.0.0.1:${port}: nothing is listening there.`,
    );
});

it("still reports a cancelled request as a cancellation", async () => {
    const client = kubernetesClient({
        server: "https://127.0.0.1:1",
        token: "t",
        certificate: null,
    });

    const controller = new AbortController();

    controller.abort();

    await expect(
        client.send("GET", "/version", { signal: controller.signal }),
    ).rejects.not.toBeInstanceOf(KubernetesApiError);
});
