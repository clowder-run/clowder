import { PassThrough } from "node:stream";
import * as v from "valibot";
import type { KubernetesClient } from "./client";

// Websocket exec: every message is a channel byte, then that channel's bytes.
const STDIN = 0;

const STDOUT = 1;

const STDERR = 2;

// A JSON `Status` once the command ends, carrying its exit code.
const STATUS = 3;

const RESIZE = 4;

// v5 only: `[CLOSE, STDIN]` ends stdin, so a command reading it sees EOF.
const CLOSE = 255;

// v5 is Kubernetes 1.30+; older API servers hand the websocket to kubelets that speak v4.
const PROTOCOLS = ["v5.channel.k8s.io", "v4.channel.k8s.io"];

// What `podRun` keeps of each output stream, like the sidecar's exec.
const MAX_OUTPUT = 1024 * 1024;

// What a shell's output may hold for a reader that falls behind; undici's WebSocket can't pause.
const MAX_PENDING = 4 * 1024 * 1024;

const statusSchema = v.object({
    status: v.optional(v.string()),
    message: v.optional(v.string()),
    details: v.optional(
        v.object({
            causes: v.optional(
                v.array(
                    v.object({ reason: v.optional(v.string()), message: v.optional(v.string()) }),
                ),
            ),
        }),
    ),
});

// The runtime's "OCI runtime exec failed: ... executable file not found in $PATH" doesn't say why.
const NO_SHELL =
    "This image has no shell, so there's nothing to open a terminal in. Images built FROM scratch or on distroless have none; use the Logs tab instead.";

/** One message: the channel byte, then `payload` as UTF-8. */
export function execFrame(channel: number, payload: string) {
    const bytes = new TextEncoder().encode(payload);
    const frame = new Uint8Array(bytes.length + 1);

    frame[0] = channel;
    frame.set(bytes, 1);

    return frame;
}

/** Resizes the TTY of an exec opened with `tty`. */
export function resizeFrame(cols: number, rows: number) {
    return execFrame(RESIZE, JSON.stringify({ Width: cols, Height: rows }));
}

/** The exit code in a channel 3 `Status`; throws when the command never ran, e.g. no such binary. */
export function execExitCode(payload: string) {
    const status = v.parse(statusSchema, JSON.parse(payload));

    if (status.status === "Success") return 0;

    const code = status.details?.causes?.find((cause) => cause.reason === "ExitCode")?.message;

    if (code === undefined) throw new Error(status.message ?? "The command couldn't run.");

    return Number(code);
}

/**
 * Opens an exec of `command` in a pod's container, resolving once the API server accepted it.
 * `handle` gets each non-empty frame; `closed` settles when the connection ends. Both listen from
 * the start, since frames can arrive in the same read as the upgrade.
 */
async function openExec(
    client: KubernetesClient,
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    tty: boolean,
    handle: (channel: number, payload: Uint8Array) => void,
    signal?: AbortSignal,
) {
    const query = new URLSearchParams({
        container,
        stdin: "true",
        stdout: "true",
        // A TTY merges stderr into stdout.
        stderr: String(!tty),
        tty: String(tty),
    });

    for (const arg of command) query.append("command", arg);

    const socket = client.websocket(
        `/api/v1/namespaces/${namespace}/pods/${pod}/exec?${query}`,
        PROTOCOLS,
    );

    socket.binaryType = "arraybuffer";

    socket.addEventListener("message", ({ data }) => {
        // Every stream starts with an empty frame.
        if (data instanceof ArrayBuffer && data.byteLength > 1) {
            const bytes = new Uint8Array(data);

            handle(bytes[0] ?? STDIN, bytes.subarray(1));
        }
    });

    const closed = new Promise<void>((resolve) =>
        socket.addEventListener("close", () => resolve(), { once: true }),
    );

    signal?.addEventListener("abort", () => socket.close(), { once: true });

    await new Promise<void>((resolve, reject) => {
        socket.addEventListener("open", () => resolve(), { once: true });
        // A refused upgrade comes without the API server's reason.
        socket.addEventListener(
            "error",
            () =>
                reject(
                    new Error(
                        `The API server refused to exec in ${pod}, or dropped the connection.`,
                    ),
                ),
            { once: true },
        );
    });

    const send = (frame: Uint8Array) => {
        if (socket.readyState === socket.OPEN) socket.send(frame);
    };

    return { socket, send, closed };
}

/**
 * A shell's output, and what reads each of its frames into it. Past MAX_PENDING bytes unread, it
 * says so, ends and calls `close`, since the socket can't be paused and memory would grow instead.
 */
export function shellOutput(close: () => void) {
    const output = new PassThrough();

    const handle = (channel: number, payload: Uint8Array) => {
        if (output.writableEnded) return;

        if (channel === STDOUT) {
            if (output.readableLength + output.writableLength + payload.length > MAX_PENDING) {
                output.end(
                    "\r\nThe shell was closed: its output came faster than it could be shown.\r\n",
                );
                close();

                return;
            }

            output.write(payload);
        }

        if (channel !== STATUS) return;

        // A command that never ran says why on the terminal, in words for an image without `sh`.
        try {
            execExitCode(new TextDecoder().decode(payload));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);

            output.write(
                `\r\n${message.includes("executable file not found") ? NO_SHELL : message}\r\n`,
            );
        }
    };

    return { output, handle };
}

/** An interactive `command` on a TTY in a pod's container; `output` ends when it exits. */
export async function podShell(
    client: KubernetesClient,
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    cols: number,
    rows: number,
) {
    // Aborting closes the socket, even when output overflows before `openExec` returns it.
    const overflow = new AbortController();
    const { output, handle } = shellOutput(() => overflow.abort());

    const { socket, send, closed } = await openExec(
        client,
        namespace,
        pod,
        container,
        command,
        true,
        handle,
        overflow.signal,
    );

    void closed.then(() => output.end());
    send(resizeFrame(cols, rows));

    return {
        output,
        write: (data: string) => send(execFrame(STDIN, data)),
        resize: (cols: number, rows: number) => send(resizeFrame(cols, rows)),
        close: () => socket.close(),
    };
}

export type ExecResult = { stdout: string; stderr: string; exitCode: number; truncated: boolean };

/**
 * Runs `command` in a pod's container with `stdin`, then ends stdin. Keeps up to 1 MiB of each
 * output stream; `truncated` says stdout was cut.
 */
export async function podRun(
    client: KubernetesClient,
    namespace: string,
    pod: string,
    container: string,
    command: string[],
    stdin: string,
    signal?: AbortSignal,
): Promise<ExecResult> {
    const streams: Record<typeof STDOUT | typeof STDERR, Uint8Array[]> = {
        [STDOUT]: [],
        [STDERR]: [],
    };

    const sizes = { [STDOUT]: 0, [STDERR]: 0 };
    let truncated = false;
    let status: string | undefined;

    const { socket, send, closed } = await openExec(
        client,
        namespace,
        pod,
        container,
        command,
        false,
        (channel, payload) => {
            if (channel === STATUS) status = new TextDecoder().decode(payload);

            if (channel !== STDOUT && channel !== STDERR) return;

            // Past the limit, output is dropped, so the command still runs to its exit code.
            if (sizes[channel] + payload.length > MAX_OUTPUT) {
                if (channel === STDOUT) truncated = true;

                return;
            }

            streams[channel].push(payload);
            sizes[channel] += payload.length;
        },
        signal,
    );

    // v4 can't end stdin, so a command reading it would wait forever.
    if (stdin && socket.protocol !== PROTOCOLS[0]) {
        socket.close();
        throw new Error("Running this needs Kubernetes 1.30 or later.");
    }

    if (stdin) send(execFrame(STDIN, stdin));

    if (socket.protocol === PROTOCOLS[0]) send(new Uint8Array([CLOSE, STDIN]));

    await closed;

    if (status === undefined)
        throw signal?.aborted
            ? signal.reason
            : new Error("The connection closed before the command finished.");

    return {
        stdout: Buffer.concat(streams[STDOUT]).toString(),
        stderr: Buffer.concat(streams[STDERR]).toString(),
        exitCode: execExitCode(status),
        truncated,
    };
}
