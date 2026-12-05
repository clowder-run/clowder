import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
        expect(command).toContain(
            `<<'CLOWDER_YAML' &&\n${serviceAccount.trimEnd()}\nCLOWDER_YAML\n`,
        );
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

    it("leaves out values that are empty, aren't base64 or were cut off", () => {
        const token = btoa("eyJhbGciOi.payload.signature");

        expect(parseConnectOutput("server=\ntoken=not base64!")).toEqual({});
        // No CA in the kubeconfig: a public CA signed the API server's certificate.
        expect(parseConnectOutput("ca=")).toEqual({ certificate: "" });
        expect(
            parseConnectOutput(
                `token=${token.slice(0, 20)}\nca=${btoa("-----BEGIN CERTIFICATE-----\nMII")}`,
            ),
        ).toEqual({});
    });

    it("stops when kubectl apply fails, instead of waiting for a token forever", () => {
        const bin = mkdtempSync(join(tmpdir(), "kubectl-"));

        writeFileSync(join(bin, "kubectl"), "#!/bin/sh\ncat >/dev/null\nexit 1\n", { mode: 0o755 });

        const run = spawnSync("sh", ["-c", connectCommand(serviceAccount)], {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            encoding: "utf8",
            timeout: 5_000,
        });

        expect(run.error).toBeUndefined();
        expect(run.status).not.toBe(0);
        expect(run.stdout).not.toContain("server=");
        expect(connectCommand(serviceAccount)).toContain("--minify --flatten");
    });

    it("spots an API server address only the kubectl machine can reach", () => {
        expect(isLoopbackServer("https://127.0.0.1:6443")).toBe(true);
        expect(isLoopbackServer("https://localhost:6443")).toBe(true);
        expect(isLoopbackServer("https://[::1]:6443")).toBe(true);
        expect(isLoopbackServer("https://0.0.0.0:6550")).toBe(true);
        expect(isLoopbackServer("https://127.example.com:6443")).toBe(false);
        expect(isLoopbackServer("https://10.0.0.2:6443")).toBe(false);
        expect(isLoopbackServer("")).toBe(false);
    });
});
