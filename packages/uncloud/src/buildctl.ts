import { spawn } from "node:child_process";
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

export type DockerfileBuild = {
    /** Directories on this machine. */
    context: string;
    dockerfileDirectory: string;
    dockerfile: string;
    target: string | undefined;
    args: Record<string, string>;
    /** Every reference the image is pushed to. */
    destinations: string[];
};

/** Builds a Dockerfile on the builder at `address`, which pushes the image straight to the machines. */
export function runBuild(
    workspace: Workspace,
    address: string,
    build: DockerfileBuild,
    log: (line: string) => void,
    signal: AbortSignal,
) {
    const args = [
        "--addr",
        address,
        "build",
        "--progress=plain",
        "--frontend=dockerfile.v0",
        `--local=context=${build.context}`,
        `--local=dockerfile=${build.dockerfileDirectory}`,
        `--opt=filename=${build.dockerfile}`,
        ...(build.target ? [`--opt=target=${build.target}`] : []),
        ...Object.entries(build.args).map(([key, value]) => `--opt=build-arg:${key}=${value}`),
        // Uncloud's registry speaks plain HTTP on the machines' private network.
        `--output=type=image,"name=${build.destinations.join(",")}",push=true,registry.insecure=true`,
    ];

    return new Promise<void>((resolve, reject) => {
        const child = spawn("buildctl", args, {
            env: toolEnv(workspace),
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
