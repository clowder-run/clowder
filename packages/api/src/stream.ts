// return() cannot interrupt an async generator's pending next(). Abort its work
// first so an idle subscription also releases upstream requests on disconnect.
export function cancellableStream<T>(
    create: (signal: AbortSignal) => AsyncGenerator<T>,
    signal?: AbortSignal,
) {
    const controller = new AbortController();

    const iterator = create(
        signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    );

    const finish = iterator.return.bind(iterator);
    iterator.return = (value) => {
        controller.abort();

        return finish(value);
    };

    return iterator;
}

/** How often a stream or shell, which outlives the check made when it opened, asks again. */
const ACCESS_RECHECK_MS = 60_000;

/**
 * Repeats `check` until `stop`. Its `signal` aborts once a check throws, whether access is gone or
 * can't be verified. Before handing something over, `refresh` checks again if the timer is late.
 */
export function recheckAccess(
    check: () => Promise<void>,
    everyMs = ACCESS_RECHECK_MS,
): {
    signal: AbortSignal;
    recheck: () => Promise<void>;
    refresh: () => Promise<void>;
    stop: () => void;
} {
    const controller = new AbortController();
    let checkedAt = performance.now();

    const recheck = () => {
        checkedAt = performance.now();

        return check().catch(() => controller.abort());
    };

    const timer = setInterval(() => void recheck(), everyMs);

    timer.unref();

    return {
        signal: controller.signal,
        recheck,
        refresh: async () => {
            if (performance.now() - checkedAt >= everyMs) await recheck();
        },
        stop: () => clearInterval(timer),
    };
}
