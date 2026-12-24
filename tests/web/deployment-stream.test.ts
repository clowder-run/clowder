import { ORPCError } from "@orpc/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { subscribeToStream } from "../../apps/web/src/lib/deployments/stream";

afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

it("reconnects with the consumed cursor only after transport failure, not completion", async () => {
    vi.useFakeTimers();
    let cursor = 0;
    const events: number[] = [];

    const connect = vi.fn(async () =>
        (async function* () {
            if (cursor === 0) {
                yield 1;
                throw new TypeError("Network disconnected");
            }

            expect(cursor).toBe(1);
            yield 2;
        })(),
    );

    const error = vi.fn();

    const stop = subscribeToStream(
        connect,
        (event) => {
            cursor = event;
            events.push(event);
        },
        error,
        () => cursor === 2,
    );

    await vi.advanceTimersByTimeAsync(0);
    expect(error).toHaveBeenCalledWith(expect.any(TypeError), true);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(events).toEqual([1, 2]);
    await vi.advanceTimersByTimeAsync(10000);
    expect(connect).toHaveBeenCalledTimes(2);
    stop();
});

it("reconnects after an unexpected clean EOF", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);

    const connect = vi.fn(async () =>
        (async function* () {
            yield 1;
        })(),
    );

    const onError = vi.fn();
    const stop = subscribeToStream(connect, vi.fn(), onError);
    await vi.advanceTimersByTimeAsync(1000);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledWith(
        expect.objectContaining({ message: "Live stream ended unexpectedly." }),
        true,
    );
    stop();
});

it("aborts an open stream, ignores late events, and cancels scheduled reconnects", async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    let release = () => {};

    const waiting = new Promise<void>((resolve) => {
        release = resolve;
    });

    const connect = vi.fn(async (current: AbortSignal) => {
        signal = current;

        return (async function* () {
            await waiting;
            yield 1;
        })();
    });

    const event = vi.fn();
    const stop = subscribeToStream(connect, event, vi.fn());
    stop();
    expect(signal?.aborted).toBe(true);
    release();
    await vi.advanceTimersByTimeAsync(10000);
    expect(event).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);

    const failing = vi.fn(async (): Promise<AsyncIterable<number>> => {
        throw new TypeError("Offline");
    });

    const stopRetry = subscribeToStream(failing, event, vi.fn());
    await vi.advanceTimersByTimeAsync(0);
    stopRetry();
    await vi.advanceTimersByTimeAsync(10000);
    expect(failing).toHaveBeenCalledTimes(1);
});

it("does not retry API errors", async () => {
    vi.useFakeTimers();

    for (const code of [
        "NOT_FOUND",
        "UNAUTHORIZED",
        "FORBIDDEN",
        "INTERNAL_SERVER_ERROR",
        "BAD_GATEWAY",
    ] as const) {
        const error = new ORPCError(code);

        const connect = vi.fn(async (): Promise<AsyncIterable<never>> => {
            throw error;
        });

        const onError = vi.fn();
        const stop = subscribeToStream(connect, vi.fn(), onError);
        await vi.advanceTimersByTimeAsync(10000);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(onError).toHaveBeenCalledWith(error, false);
        stop();
    }
});

it("does not reconnect when the event consumer fails or closes from the error callback", async () => {
    vi.useFakeTimers();

    const connect = vi.fn(async () =>
        (async function* () {
            yield 1;
        })(),
    );

    const error = new TypeError("Rendering failed");
    const onError = vi.fn();

    const stop = subscribeToStream(
        connect,
        () => {
            throw error;
        },
        onError,
    );

    await vi.advanceTimersByTimeAsync(10000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, false);
    stop();

    const failing = vi.fn(async (): Promise<AsyncIterable<never>> => {
        throw new TypeError("Offline");
    });

    const stopOnError = subscribeToStream(failing, vi.fn(), () => stopOnError());
    await vi.advanceTimersByTimeAsync(10000);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
});

it("retries opted-in log discovery failures but still stops on revoked access", async () => {
    vi.useFakeTimers();
    const gateway = new ORPCError("BAD_GATEWAY");
    const forbidden = new ORPCError("FORBIDDEN");

    const connect = vi.fn(async (): Promise<AsyncIterable<never>> => {
        throw gateway;
    });

    const onError = vi.fn();
    const stop = subscribeToStream(connect, vi.fn(), onError, () => false, ["BAD_GATEWAY"]);

    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(onError).toHaveBeenLastCalledWith(gateway, true);
        connect.mockImplementationOnce(async () => {
            throw forbidden;
        });
        await vi.advanceTimersByTimeAsync(2000);
        expect(connect).toHaveBeenCalledTimes(2);
        expect(onError).toHaveBeenLastCalledWith(forbidden, false);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(connect).toHaveBeenCalledTimes(2);
    } finally {
        stop();
    }
});

it("backs off exponentially up to 30s and resets after receiving an event", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);

    let shouldYield = false;

    const connect = vi.fn(async () => {
        if (shouldYield) {
            shouldYield = false;

            return (async function* () {
                yield 42;
                throw new TypeError("Dropped after event");
            })();
        }

        throw new TypeError("Offline");
    });

    const events: number[] = [];
    const stop = subscribeToStream(connect, (event) => events.push(event), vi.fn());

    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(connect).toHaveBeenCalledTimes(1);

        for (const expectedDelay of [1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
            const callsBefore = connect.mock.calls.length;

            await vi.advanceTimersByTimeAsync(expectedDelay - 1);
            expect(connect).toHaveBeenCalledTimes(callsBefore);
            await vi.advanceTimersByTimeAsync(1);
            expect(connect).toHaveBeenCalledTimes(callsBefore + 1);
        }

        // Next attempt yields an event before failing, which must reset backoff back to 1000ms.
        shouldYield = true;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(events).toEqual([42]);

        const callsAfterEvent = connect.mock.calls.length;

        await vi.advanceTimersByTimeAsync(999);
        expect(connect).toHaveBeenCalledTimes(callsAfterEvent);
        await vi.advanceTimersByTimeAsync(1);
        expect(connect).toHaveBeenCalledTimes(callsAfterEvent + 1);
    } finally {
        stop();
    }
});

it("pauses retries while hidden or offline, resumes on visibility/online, and cleans up listeners", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);

    const fakeDocument = new EventTarget();
    const winTarget = new EventTarget();
    let hidden = true;
    let onLine = false;

    Object.defineProperty(fakeDocument, "hidden", {
        get: () => hidden,
        configurable: true,
    });

    const addDocListener = vi.spyOn(fakeDocument, "addEventListener");
    const removeDocListener = vi.spyOn(fakeDocument, "removeEventListener");
    const addWinListener = vi.spyOn(winTarget, "addEventListener");
    const removeWinListener = vi.spyOn(winTarget, "removeEventListener");

    vi.stubGlobal("document", fakeDocument);
    vi.stubGlobal("window", winTarget);
    vi.stubGlobal("navigator", {
        get onLine() {
            return onLine;
        },
    });

    const connect = vi.fn(async (): Promise<AsyncIterable<never>> => {
        throw new TypeError("Offline");
    });

    const stop = subscribeToStream(connect, vi.fn(), vi.fn());

    try {
        await vi.advanceTimersByTimeAsync(0);
        expect(connect).toHaveBeenCalledTimes(1);
        expect(addDocListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
        expect(addWinListener).toHaveBeenCalledWith("online", expect.any(Function));

        // While hidden and offline, no retry timers run.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(connect).toHaveBeenCalledTimes(1);

        // Becoming visible while still offline keeps retries paused.
        hidden = false;
        fakeDocument.dispatchEvent(new Event("visibilitychange"));
        await vi.advanceTimersByTimeAsync(5000);
        expect(connect).toHaveBeenCalledTimes(1);

        // Coming back online resumes immediately.
        onLine = true;
        winTarget.dispatchEvent(new Event("online"));
        await vi.advanceTimersByTimeAsync(0);
        expect(connect).toHaveBeenCalledTimes(2);
    } finally {
        stop();
    }

    expect(removeDocListener).toHaveBeenCalledWith("visibilitychange", expect.any(Function));
    expect(removeWinListener).toHaveBeenCalledWith("online", expect.any(Function));

    // Events after stop must not trigger reconnects.
    fakeDocument.dispatchEvent(new Event("visibilitychange"));
    winTarget.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(5000);
    expect(connect).toHaveBeenCalledTimes(2);
});

it("backs off from a stream that answers but keeps ending, and starts over once one lasted", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    let lasts = 0;

    const connect = vi.fn(async () =>
        (async function* () {
            yield 1;

            if (lasts) await new Promise((resolve) => setTimeout(resolve, lasts));
        })(),
    );

    const stop = subscribeToStream(connect, vi.fn(), vi.fn());

    // After 1, 2, 4, 4 and 4 seconds.
    await vi.advanceTimersByTimeAsync(15_500);
    expect(connect).toHaveBeenCalledTimes(6);

    lasts = 10_000;
    await vi.advanceTimersByTimeAsync(4_000);
    expect(connect).toHaveBeenCalledTimes(7);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(connect).toHaveBeenCalledTimes(8);
    stop();
});
