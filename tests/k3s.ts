import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { K3sContainer } from "@testcontainers/k3s";
import YAML from "yaml";
import { dockerGateway } from "./docker-gateway";

/** A real k3s cluster (Traefik disabled, so no Gateway API), reached with the shipped ServiceAccount. */
export async function startK3s() {
    // Clowder refuses loopback API servers, so tests reach k3s through a private address.
    const gateway = dockerGateway();

    const k3s = await new K3sContainer("rancher/k3s:v1.31.2-k3s1")
        .withCommand([
            "server",
            `--tls-san=${gateway}`,
            "--disable=traefik",
            // A nearly full host disk would taint the node with disk pressure mid-run.
            "--kubelet-arg=eviction-hard=imagefs.available<1%,nodefs.available<1%",
        ])
        .start();

    async function kubectl(...args: string[]) {
        const { stdout, output, exitCode } = await k3s.exec(["kubectl", ...args]);

        if (exitCode !== 0) throw new Error(`kubectl ${args.join(" ")}: ${output}`);

        // kubectl prints warnings of its own to stderr.
        return stdout.trim();
    }

    await k3s.copyContentToContainer([
        {
            content: await readFile(
                resolve(import.meta.dirname, "../packages/kubernetes/src/service-account.yaml"),
            ),
            target: "/tmp/clowder.yaml",
        },
    ]);
    await kubectl("apply", "-f", "/tmp/clowder.yaml");

    // The token controller fills the Secret shortly after it's created.
    let token = "";

    while (!token) {
        token = await kubectl(
            "-n",
            "clowder-system",
            "get",
            "secret",
            "clowder-token",
            "-o",
            "jsonpath={.data.token}",
        );

        if (!token) await delay(500);
    }

    const { cluster } = YAML.parse(k3s.getKubeConfig()).clusters[0];

    const server = new URL(cluster.server);
    server.hostname = gateway;

    const credentials = {
        server: server.origin,
        token: Buffer.from(token, "base64").toString(),
        certificate: Buffer.from(cluster["certificate-authority-data"], "base64").toString(),
    };

    return { k3s, kubectl, credentials };
}
