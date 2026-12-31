import { client, orpc, queryClient } from "$lib/api/orpc";
import { streamErrorToast, subscribeToStream } from "$lib/deployments/stream";
import {
    classifyLog,
    liveStreamStatus,
    logByteCost,
    logEntryKey,
    selectedLogServices,
    trimLogLines,
    type DisplayLog,
    type LogServiceState,
} from "$lib/resources/logs";
import type { ResourceLog } from "@clowder/api/routers/resources/logs";
import { untrack } from "svelte";

// The live tail is a window, not an archive: older lines come from a stored search. Larger
// buffers made every flush, filter and chart pass slow enough to freeze or crash the tab.
const MAX_LIVE_LINES = 10_000;

const MAX_LIVE_BYTES = 16 * 1024 * 1024;

export type ViewLog = DisplayLog & { key: string; resourceId: string };

let nextId = 0;

export function decorateLogs(entries: ResourceLog[], resourceId: string): ViewLog[] {
    return entries.map((entry) => ({
        ...entry,
        id: nextId++,
        resourceId,
        key: logEntryKey(entry),
        time: Date.parse(entry.timestamp),
        level: classifyLog(entry.message),
    }));
}

const FLUSH_INTERVAL_MS = 100;

const flushes = new Set<() => void>();

let flushTimer: ReturnType<typeof setInterval> | undefined;

/** Runs `flush` with every other stream's, so a page merging several of them does it once a tick, not once for each. */
function onFlushTick(flush: () => void) {
    flushes.add(flush);

    flushTimer ??= setInterval(() => {
        for (const run of flushes) run();
    }, FLUSH_INTERVAL_MS);

    return () => {
        flushes.delete(flush);

        if (flushes.size) return;

        clearInterval(flushTimer);
        flushTimer = undefined;
    };
}

/**
 * A resource's live log tail, shared by the resource logs page and the canvas panel.
 * Create it while a component initialises; it follows the getters and stops with the component.
 */
export class LogStream {
    logs = $state.raw<ViewLog[]>([]);

    discarded = $state(0);

    error = $state("");

    reconnecting = $state(false);

    serviceStates = $state<LogServiceState[]>([]);

    attempt = $state(0);

    /** Changes when the streamed selection does; service IDs can churn during a deployment without it. */
    scopeKey = $derived.by(() => {
        const names = this.getNames();

        return `${this.getProjectId()}/${this.getResourceId()}/${names === null ? "all" : names.join(",")}`;
    });

    failures = $derived(
        this.serviceStates.filter(
            (service) => service.state === "error" || service.state === "reconnecting",
        ),
    );

    status = $derived.by(() =>
        liveStreamStatus(
            this.getPaused(),
            this.reconnecting,
            this.error,
            this.serviceStates,
            this.getSelectedIds().length,
        ),
    );

    // Replaced by each open stream so the pause button can show what is buffered.
    flush = () => {};

    private toast = streamErrorToast();

    constructor(
        private getProjectId: () => string,
        private getResourceId: () => string,
        /** Selected service names; null streams every service. */
        private getNames: () => string[] | null,
        private getSelectedIds: () => string[],
        private getPaused: () => boolean,
        private getEnabled: () => boolean,
    ) {
        $effect.pre(() => {
            void this.scopeKey;
            this.logs = [];
            this.discarded = 0;
            this.error = "";
            this.reconnecting = false;
            this.serviceStates = [];
        });

        $effect(() => this.open());
    }

    reconnect() {
        this.attempt++;
        this.reconnecting = false;
    }

    // Tracks selection intent, not IDs that can change during a deployment.
    private open() {
        void this.scopeKey;

        const names = untrack(() => {
            const selection = this.getNames();

            return selection === null ? null : [...selection];
        });

        const scope = { projectId: this.getProjectId(), resourceId: this.getResourceId() };

        const servicesKey = orpc.resources.listLogServices.queryKey({ input: scope });

        void this.attempt;

        if (!this.getEnabled() || this.getPaused() || names?.length === 0) return;

        this.reconnecting = false;
        let incoming: ResourceLog[] = [];
        let overflow = false;
        let incomingBytes = 0;
        let replaceTail = true;
        let stop = () => {};

        const flush = () => {
            if (!incoming.length) return;

            // Timestamps are fixed-width ISO strings, so a plain comparison orders them; both
            // halves are already mostly sorted, which the engine's merge sort handles in linear time.
            const combined = [
                ...(replaceTail ? [] : this.logs),
                ...decorateLogs(incoming, scope.resourceId),
            ].sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));

            if (replaceTail) this.discarded = 0;
            replaceTail = false;
            incoming = [];
            incomingBytes = 0;

            const { kept, removed } = trimLogLines(combined, MAX_LIVE_LINES, MAX_LIVE_BYTES);

            this.discarded += removed;
            this.logs = kept;
        };

        const stopFlushing = onFlushTick(flush);
        this.flush = flush;
        stop = untrack(() =>
            subscribeToStream(
                (signal) => {
                    // Uncloud reconnects replay the recent tail, not an exactly-once cursor.
                    // Keep the previous buffer visible until the first replay batch arrives.
                    replaceTail = true;
                    incoming = [];
                    incomingBytes = 0;
                    this.error = "";
                    this.serviceStates = this.getSelectedIds().map((id) => ({
                        id,
                        state: "connecting",
                    }));

                    // Resolve names and open current IDs together on the server, avoiding a refetch/open race.
                    return this.toast.connected(
                        client.resources.streamLogs(
                            { ...scope, serviceNames: names ?? undefined },
                            { signal },
                        ),
                    );
                },
                (event) => {
                    this.reconnecting = false;

                    if (event.type === "services") {
                        if (event.services.length === 0) {
                            this.logs = [];
                            this.discarded = 0;
                        }

                        queryClient.setQueryData(servicesKey, {
                            services: event.services,
                            historyAvailable: event.historyAvailable,
                            retentionDays: event.retentionDays,
                        });
                        this.serviceStates = selectedLogServices(event.services, names).map(
                            (service) => ({ id: service.id, state: "connecting" }),
                        );
                    } else if (event.type === "reset") {
                        this.logs = this.logs.filter((log) => log.serviceId !== event.serviceId);
                        incoming = incoming.filter((log) => log.serviceId !== event.serviceId);
                        incomingBytes = incoming.reduce(
                            (sum, log) => sum + logByteCost(log.message),
                            0,
                        );

                        const replacement = event.replacement;

                        if (replacement) {
                            queryClient.setQueryData(servicesKey, (current) =>
                                current
                                    ? {
                                          ...current,
                                          services: current.services.map((service) =>
                                              service.id === event.serviceId
                                                  ? replacement
                                                  : service,
                                          ),
                                      }
                                    : current,
                            );
                            this.serviceStates = this.serviceStates.map((service) =>
                                service.id === event.serviceId
                                    ? { id: replacement.id, state: "connecting" }
                                    : service,
                            );
                        }
                    } else if (event.type === "status") {
                        this.serviceStates = this.serviceStates.map((service) =>
                            service.id === event.serviceId
                                ? {
                                      id: service.id,
                                      state: event.state,
                                      message: event.message,
                                  }
                                : service,
                        );
                    } else {
                        for (const log of event.logs) {
                            incoming.push(log);
                            incomingBytes += logByteCost(log.message);
                        }

                        if (incoming.length > 2000 || incomingBytes > 4 * 1024 * 1024) {
                            flush();

                            // Browsers slow a hidden tab's timers, so a modest log piles up between two flushes.
                            if (document.hidden) return;

                            overflow = true;
                            this.error =
                                "Log volume exceeded the live buffer. Reconnect or search a time range.";
                            stopFlushing();
                            stop();
                        }
                    }
                },
                (error, retrying) => {
                    flush();
                    this.error = error.message;
                    this.reconnecting = retrying;

                    // A stopped stream shows its error inline next to the reconnect button.
                    if (retrying) this.toast.show(error, true);
                    else {
                        this.toast.clear();
                        stopFlushing();
                    }
                },
                () => {
                    const ended =
                        overflow ||
                        (this.serviceStates.length > 0 &&
                            this.serviceStates.every((service) => service.state === "error"));

                    if (ended) {
                        flush();
                        stopFlushing();
                    }

                    return ended;
                },
                ["BAD_GATEWAY"],
            ),
        );

        return () => {
            stopFlushing();
            stop();
            this.toast.clear();
            this.flush = () => {};
        };
    }
}
