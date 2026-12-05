import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
    connectCommand,
    isLoopbackServer,
    parseConnectOutput,
} from "../../apps/web/src/lib/kubernetes-connect";

const serviceAccount = readFileSync(
    resolve(import.meta.dirname, "../../packages/kubernetes/src/service-account.yaml"),
    "utf8",
);

describe("connecting a Kubernetes cluster with one command", () => {
    it("carries the ServiceAccount whole in a heredoc it can't end early", () => {
        const command = connectCommand(serviceAccount);

        expect(serviceAccount).not.toMatch(/^CLOWDER_YAML$/mu);
        expect(command).toContain(`<<'CLOWDER_YAML'\n${serviceAccount.trimEnd()}\nCLOWDER_YAML\n`);
    });

    it("reads the values out of kubectl's output, decoded", () => {
        const pem = "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----";

        const output = [
            "namespace/clowder-system created",
            "serviceaccount/clowder unchanged",
            "server=https://10.0.0.2:6443",
            `ca=${btoa(`${pem}\n`)}`,
            `token=${btoa("eyJhbGciOi.payload.signature")}\r`,
        ].join("\n");

        expect(parseConnectOutput(output)).toEqual({
            server: "https://10.0.0.2:6443",
            certificate: pem,
            token: "eyJhbGciOi.payload.signature",
        });
    });

    it("leaves out values that are empty or aren't base64", () => {
        expect(parseConnectOutput("server=\nca=\ntoken=not base64!")).toEqual({});
    });

    it("spots an API server address only the kubectl machine can reach", () => {
        expect(isLoopbackServer("https://127.0.0.1:6443")).toBe(true);
        expect(isLoopbackServer("https://localhost:6443")).toBe(true);
        expect(isLoopbackServer("https://[::1]:6443")).toBe(true);
        expect(isLoopbackServer("https://10.0.0.2:6443")).toBe(false);
        expect(isLoopbackServer("")).toBe(false);
    });
});
