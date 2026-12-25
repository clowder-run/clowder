import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { stripVTControlCharacters } from "node:util";
import type { Workspace } from "./ssh-setup";

// Bytes copied so far, redrawn many times a second; the step's own DONE line is enough.
const TRANSFER_PROGRESS = /^#\d+ (?:sha256:\S+|extracting|transferring)/u;

const LOST_CONNECTION = /code = Unavailable|closing transport|error reading from server|EOF$/u;

// No app secrets, and the job's own directory as HOME.
const toolEnv = (workspace: Workspace) => ({
    PATH: process.env.PATH ?? "",
    HOME: workspace.dir,
});

/**
 * Serves a builder's BuildKit API on a Unix socket. Each connection runs `buildctl dial-stdio`
 * inside the builder through `uc exec`, so BuildKit, which runs anything it's asked to, never
 * listens on a network.
 */
export async function serveBuildkit(workspace: Workspace, service: string) {
    const path = join(workspace.dir, "buildkit.sock");
    const open = new Set<Socket>();

    const server = createServer((socket) => {
        open.add(socket);

        const child = spawn(
            "uc",
            ["--uncloud-config", workspace.config, "exec", "-T", service, "buildctl", "dial-stdio"],
            { env: toolEnv(workspace), stdio: ["pipe", "pipe", "ignore"] },
        );

        child.on("error", () => socket.destroy());
        child.on("close", () => socket.destroy());
        child.stdin.on("error", () => socket.destroy());
        socket.on("error", () => socket.destroy());
        socket.on("close", () => {
            open.delete(socket);
            child.kill();
        });
        socket.pipe(child.stdin);
        child.stdout.pipe(socket);
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, resolve);
    });

    return {
        address: `unix://${path}`,
        async close() {
            const closed = new Promise<void>((resolve) => server.close(() => resolve()));

            for (const socket of open) socket.destroy();
            await closed;
        },
    };
}

/** Railpack's BuildKit frontend: Alpine with the static `railpack` binary, which also prepares plans. */
export const RAILPACK_IMAGE =
    "ghcr.io/railwayapp/railpack-frontend:v0.46.1@sha256:b496b103f716c43992c61bb525411f505942136811c336b30329421a038a59ef";

/** The options that build a Dockerfile; directories are on this machine. */
export function dockerfileOptions(
    context: string,
    dockerfileDirectory: string,
    dockerfile: string,
    target: string | undefined,
    args: Record<string, string>,
) {
    return [
        "--frontend=dockerfile.v0",
        `--local=context=${context}`,
        `--local=dockerfile=${dockerfileDirectory}`,
        `--opt=filename=${dockerfile}`,
        ...(target ? [`--opt=target=${target}`] : []),
        ...Object.entries(args).map(([key, value]) => `--opt=build-arg:${key}=${value}`),
    ];
}

const SECRET_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * The options that build a Railpack plan in `planDirectory`. `cacheKey` keeps its cache mounts
 * apart from other resources' on the same builder, which could otherwise poison them.
 */
export function railpackOptions(
    context: string,
    planDirectory: string,
    cacheKey: string,
    secrets: Record<string, string>,
) {
    for (const key of Object.keys(secrets))
        if (!SECRET_KEY.test(key)) throw new Error(`Invalid build secret name "${key}".`);

    return [
        "--frontend=gateway.v0",
        `--opt=source=${RAILPACK_IMAGE}`,
        `--local=context=${context}`,
        `--local=dockerfile=${planDirectory}`,
        // Railpack reads these as build arguments only.
        `--opt=build-arg:cache-key=${cacheKey}`,
        `--opt=build-arg:secrets-hash=${secretsHash(secrets)}`,
        // Railpack's plan only asks for variables with a value, and buildctl may refuse an empty one.
        ...Object.entries(secrets).flatMap(([key, value]) =>
            value ? [`--secret=id=${key},env=${SECRET_ENV}${key}`] : [],
        ),
    ];
}

// Secrets reach buildctl under a prefix, so one named like PATH or HOME can't change its own environment.
const SECRET_ENV = "CLOWDER_SECRET_";

/** `secrets` as the environment the `--secret` options of `railpackOptions` read. */
export function secretEnv(secrets: Record<string, string>) {
    return Object.fromEntries(
        Object.entries(secrets).map(([key, value]) => [`${SECRET_ENV}${key}`, value]),
    );
}

/** Changes when a secret's value does, so the steps that read it run again. */
export function secretsHash(secrets: Record<string, string>) {
    const pairs = Object.entries(secrets)
        .map(([key, value]) => `${key}=${value}`)
        .toSorted();

    return createHash("sha256").update(pairs.join("\n")).digest("hex");
}

/** Pushes the image straight to every machine in `destinations`. */
export function pushOutput(destinations: string[]) {
    // Uncloud's registry speaks plain HTTP on the machines' private network.
    return `--output=type=image,"name=${destinations.join(",")}",push=true,registry.insecure=true`;
}

/**
 * Runs `buildctl build` with `options` on the builder at `address`. `secrets` are its environment,
 * for the `--secret id=KEY,env=KEY` options to read.
 */
export function runBuild(
    workspace: Workspace,
    address: string,
    options: string[],
    secrets: Record<string, string>,
    log: (line: string) => void,
    signal: AbortSignal,
) {
    const args = ["--addr", address, "build", "--progress=plain", ...options];

    return new Promise<void>((resolve, reject) => {
        const child = spawn("buildctl", args, {
            env: { ...secrets, ...toolEnv(workspace) },
            stdio: ["ignore", "ignore", "pipe"],
            signal,
        });

        let failure = "";

        createInterface({ input: child.stderr }).on("line", (line) => {
            const text = stripVTControlCharacters(line).trim();

            // buildctl ends with the reason on an `error:` line; the caller logs it.
            if (text.startsWith("error: ")) failure = text.slice("error: ".length);
            else if (text && !TRANSFER_PROGRESS.test(text)) log(text);
        });

        child.on("error", (error: NodeJS.ErrnoException) =>
            reject(
                error.code === "ENOENT"
                    ? new Error(
                          "buildctl is not installed. Clowder's Docker images include it; in development, put it on your PATH.",
                      )
                    : error,
            ),
        );
        child.on("close", (code) => {
            if (code === 0) resolve();
            else
                reject(
                    new Error(
                        LOST_CONNECTION.test(failure)
                            ? "Lost the connection to the builder. Deploy again to retry."
                            : failure || `buildctl exited with code ${code}.`,
                    ),
                );
        });
    });
}
