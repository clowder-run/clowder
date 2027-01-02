import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import YAML from "yaml";
import { describe, expect, it } from "vite-plus/test";
import {
    connectCommand,
    isLoopbackServer,
    kubernetesConnectPlan,
    limitServiceAccount,
    parseConnectOutput,
    parseNamespaces,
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

    it("reads namespaces from text, apart from those Clowder can't use", () => {
        expect(parseNamespaces(" app-prod, app-staging\napp-prod ")).toEqual({
            names: ["app-prod", "app-staging"],
            invalid: [],
        });
        expect(parseNamespaces("")).toEqual({ names: [], invalid: [] });
        expect(
            parseNamespaces(`kube-system clowder-x Bad_Name -a a- a;id ${"a".repeat(64)} a`)
                .invalid,
        ).toEqual(["kube-system", "clowder-x", "Bad_Name", "-a", "a-", "a;id", "a".repeat(64)]);
    });

    it("binds the role only in the namespaces it's limited to", () => {
        const documents = limitServiceAccount(serviceAccount, ["prod", "staging"])
            .split("\n---\n")
            .map((document) => YAML.parse(document));

        expect(documents.some(({ kind }) => kind === "ClusterRoleBinding")).toBe(false);

        // Patching its own namespace would let the token lift the Pod Security level.
        expect(
            documents
                .find(({ kind }) => kind === "ClusterRole")
                .rules.filter(({ resources }: { resources: string[] }) =>
                    resources.includes("namespaces"),
                ),
        ).toEqual([{ apiGroups: [""], resources: ["namespaces"], verbs: ["get"] }]);

        const bindings = documents.filter(({ kind }) => kind === "RoleBinding");

        expect(bindings.map(({ metadata, roleRef }) => [metadata.namespace, roleRef.kind])).toEqual(
            [
                ["prod", "ClusterRole"],
                ["staging", "ClusterRole"],
                // Monitoring's, which was there already.
                ["clowder-system", "Role"],
            ],
        );
        expect(bindings.every(({ subjects }) => subjects[0].name === "clowder")).toBe(true);
    });

    it("refuses to produce a command or YAML for limited access until valid namespaces are listed", () => {
        expect(kubernetesConnectPlan(serviceAccount, "limited", "")).toBeNull();
        expect(kubernetesConnectPlan(serviceAccount, "limited", " , \n ")).toBeNull();
        expect(kubernetesConnectPlan(serviceAccount, "limited", "kube-system")).toBeNull();
        expect(kubernetesConnectPlan(serviceAccount, "limited", "prod, Bad_Name")).toBeNull();

        // The API refuses more than 20, after the command would have created them.
        const many = Array.from({ length: 21 }, (_, index) => `app-${index}`);

        expect(kubernetesConnectPlan(serviceAccount, "limited", many.join(" "))).toBeNull();
        expect(
            kubernetesConnectPlan(serviceAccount, "limited", many.slice(1).join(" "))?.namespaces,
        ).toHaveLength(20);

        const limited = kubernetesConnectPlan(serviceAccount, "limited", "prod, staging");

        expect(limited).not.toBeNull();
        expect(limited!.namespaces).toEqual(["prod", "staging"]);
        expect(limited!.yaml).not.toContain("kind: ClusterRoleBinding");
        expect(limited!.command).toContain("kubectl create namespace prod");
        expect(limited!.command).toContain("kubectl create namespace staging");
        expect(limited!.command).not.toContain("kind: ClusterRoleBinding");

        // Opting into every namespace returns the cluster-wide role even if namespaces were typed earlier.
        const all = kubernetesConnectPlan(serviceAccount, "all", "prod, staging");

        expect(all).not.toBeNull();
        expect(all!.namespaces).toBeUndefined();
        expect(all!.yaml).toBe(serviceAccount);
        expect(all!.command).toContain("kind: ClusterRoleBinding");
        expect(all!.command).not.toContain("kubectl create namespace");
        expect(all!.command).not.toContain("kubectl delete rolebinding");
    });

    it("creates missing namespaces without touching existing ones, and stops if creation fails", () => {
        const bin = mkdtempSync(join(tmpdir(), "kubectl-ns-"));
        const log = join(bin, "calls.log");

        // `prod` already exists; `staging` does not.
        writeFileSync(
            join(bin, "kubectl"),
            [
                "#!/bin/sh",
                `printf '%s\\n' "$*" >> "${log}"`,
                'if [ "$1" = "get" ] && [ "$2" = "namespace" ]; then',
                '    [ "$3" = "prod" ] && exit 0',
                "    exit 1",
                "fi",
                'if [ "$1" = "apply" ]; then cat >/dev/null; exit 0; fi',
                'if [ "$1" = "-n" ] && [ "$3" = "get" ] && [ "$4" = "secret" ]; then printf "dG9rZW4="; exit 0; fi',
                "exit 0",
            ].join("\n"),
            { mode: 0o755 },
        );

        const command = connectCommand(limitServiceAccount(serviceAccount, ["prod", "staging"]), [
            "prod",
            "staging",
        ]);

        const ok = spawnSync("sh", ["-c", command], {
            env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
            encoding: "utf8",
            timeout: 5_000,
        });

        expect(ok.error).toBeUndefined();
        expect(ok.status).toBe(0);

        const calls = readFileSync(log, "utf8").trim().split("\n");

        expect(calls).toContain("get namespace prod");
        expect(calls).not.toContain("create namespace prod");
        expect(calls).toContain("get namespace staging");
        expect(calls).toContain("create namespace staging");
        expect(calls.indexOf("create namespace staging")).toBeLessThan(calls.indexOf("apply -f -"));

        // If creating the first namespace fails, neither later namespaces nor `kubectl apply` run.
        const failBin = mkdtempSync(join(tmpdir(), "kubectl-ns-fail-"));
        const failLog = join(failBin, "calls.log");

        writeFileSync(
            join(failBin, "kubectl"),
            [
                "#!/bin/sh",
                `printf '%s\\n' "$*" >> "${failLog}"`,
                'if [ "$1" = "apply" ]; then cat >/dev/null; fi',
                "exit 1",
            ].join("\n"),
            { mode: 0o755 },
        );

        const failed = spawnSync("sh", ["-c", command], {
            env: { ...process.env, PATH: `${failBin}:${process.env.PATH}` },
            encoding: "utf8",
            timeout: 5_000,
        });

        expect(failed.error).toBeUndefined();
        expect(failed.status).not.toBe(0);
        expect(readFileSync(failLog, "utf8").trim().split("\n")).toEqual([
            "get namespace prod",
            "create namespace prod",
        ]);
    });
});
