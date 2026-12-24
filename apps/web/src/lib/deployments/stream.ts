import { ORPCError } from "@orpc/client";
import { toastManager } from "$lib/components/ui/toast";

const BASE_RETRY_DELAY_MS = 1000;

const MAX_RETRY_DELAY_MS = 30_000;

/** A stream the server ends sooner has nothing to follow yet, like logs before a deploy. */
const SHORT_STREAM_MS = 10_000;

/** Caps the backoff of those at 4 seconds: `streamErrorToast` takes 5 without a stream for an outage. */
const MAX_SHORT_STREAM_ATTEMPT = 2;

/** Equal jitter over [50%, 100%] of the capped exponential backoff ceiling. */
function retryDelayMs(attempt: number): number {
    const ceiling = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** attempt);

    return Math.round(ceiling * (0.5 + Math.random() * 0.5));
}

function isPaused(): boolean {
    return globalThis.document?.hidden === true || globalThis.navigator?.onLine === false;
}

/** Reconnect transport failures and explicitly retryable API errors; completed streams stay stopped. */
export function subscribeToStream<T>(
    connect: (signal: AbortSignal) => Promise<AsyncIterable<T>>,
    onEvent: (event: T) => void,
    onError: (error: Error, reconnecting: boolean) => void,
    isComplete: () => boolean = () => false,
    retryCodes: readonly string[] = [],
) {
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let waitingForResume = false;

    function onResume() {
        if (controller.signal.aborted || !waitingForResume || isPaused()) return;

        waitingForResume = false;
        attempt = 0;
        void run();
    }

    function scheduleRetry() {
        if (controller.signal.aborted) return;

        if (isPaused()) {
            waitingForResume = true;

            return;
        }

        const delay = retryDelayMs(attempt);
        attempt += 1;

        retry = setTimeout(() => {
            retry = undefined;

            if (controller.signal.aborted) return;

            if (isPaused()) {
                waitingForResume = true;

                return;
            }

            void run();
        }, delay);
    }

    async function run() {
        if (controller.signal.aborted) return;
        let delivering = false;
        const startedAt = Date.now();
        const previousAttempt = attempt;

        try {
            const stream = await connect(controller.signal);

            for await (const event of stream) {
                if (controller.signal.aborted) return;
                attempt = 0;
                delivering = true;
                onEvent(event);
                delivering = false;
            }

            if (Date.now() - startedAt < SHORT_STREAM_MS)
                attempt = Math.min(previousAttempt, MAX_SHORT_STREAM_ATTEMPT);

            if (!controller.signal.aborted && !isComplete())
                throw new Error("Live stream ended unexpectedly.");
        } catch (error) {
            if (controller.signal.aborted) return;

            // A dropped socket rejects with ConnectionClosedError, not an ORPCError, so it reconnects too.
            const reconnecting =
                !delivering && (!(error instanceof ORPCError) || retryCodes.includes(error.code));

            onError(
                error instanceof Error ? error : new Error("Stream connection failed."),
                reconnecting,
            );

            if (reconnecting && !controller.signal.aborted) scheduleRetry();
        }
    }

    globalThis.document?.addEventListener("visibilitychange", onResume);
    globalThis.window?.addEventListener("online", onResume);

    void run();

    return () => {
        controller.abort();
        clearTimeout(retry);
        retry = undefined;
        waitingForResume = false;
        globalThis.document?.removeEventListener("visibilitychange", onResume);
        globalThis.window?.removeEventListener("online", onResume);
    };
}

// Every live stream shares the one RPC WebSocket, so a dropped socket warns once, not per stream.
let id: string | undefined;

/** The shared live-stream warning toast: kept up to date while it retries, closed once it reconnects. */
export function streamErrorToast() {
    let pending: ReturnType<typeof setTimeout> | undefined;

    let latest: Error | undefined;

    function open(error: Error, reconnecting: boolean) {
        const toast = {
            type: "warning",
            title: reconnecting ? "Live updates lost. Reconnecting..." : "Live updates stopped",
            description: reconnecting
                ? error.message
                : `${error.message} Reload the page to reconnect.`,
            timeout: 0,
        };

        if (id) toastManager.update(id, toast);
        else id = toastManager.add({ ...toast, onClose: () => (id = undefined) });
    }

    function clear() {
        clearTimeout(pending);
        pending = undefined;

        if (id) toastManager.close(id);
    }

    return {
        show(error: Error, reconnecting: boolean) {
            latest = error;

            // A dropped socket usually comes back on the first retry, so only a lasting outage warns.
            if (reconnecting && !id) {
                pending ??= setTimeout(() => {
                    pending = undefined;

                    if (latest) open(latest, true);
                }, 5000);

                return;
            }

            clearTimeout(pending);
            pending = undefined;
            open(error, reconnecting);
        },
        clear,
        /** Wraps a stream's connect so the toast closes once it is back, not on its next event. */
        async connected<T>(stream: Promise<T>) {
            const result = await stream;
            clear();

            return result;
        },
    };
}
