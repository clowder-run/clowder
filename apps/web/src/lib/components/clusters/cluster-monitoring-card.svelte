<script lang="ts" module>
    /** How the state of a cluster's monitoring reads, and its badge. */
    export function monitoringStatus(status: string) {
        switch (status) {
            case "uninitialized":
                return {
                    label: "Not initialized",
                    variant: "secondary",
                } as const;
            case "queued":
                return {
                    label: "Queued",
                    variant: "warning",
                } as const;
            case "running":
                return {
                    label: "Initializing",
                    variant: "warning",
                } as const;
            case "retrying":
                return {
                    label: "Retrying",
                    variant: "warning",
                } as const;
            case "failed":
                return { label: "Failed", variant: "error" } as const;
            case "ready":
                return {
                    label: "Ready",
                    variant: "success",
                } as const;
            default:
                return { label: status, variant: "warning" } as const;
        }
    }
</script>

<script lang="ts">
    import {
        Alert,
        AlertDescription,
        AlertTitle,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Frame,
        FrameHeader,
        FramePanel,
        FrameTitle,
    } from "$lib/components/ui/frame";
    import { clusterServiceHref } from "$lib/api/hrefs";
    import { formatDate } from "$lib/format";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import PencilSimple from "phosphor-svelte/lib/PencilSimpleIcon";
    import type { AppRouterClient } from "@clowder/api/routers/index";

    type Cluster = NonNullable<
        Awaited<ReturnType<AppRouterClient["cluster"]["getCluster"]>>
    >;

    let {
        cluster,
        canViewMonitoring,
        retryPending,
        retryError,
        onretry,
        onopendialog,
    }: {
        cluster: Cluster;
        canViewMonitoring: boolean;
        retryPending: boolean;
        retryError: string;
        onretry: () => void;
        onopendialog: (
            dialog:
                | "monitoring"
                | "retention"
                | "scrape-interval"
                | "stored-metrics"
                | "initialize"
                | "reinitialize",
        ) => void;
    } = $props();

    const initializationStatus = $derived(
        cluster.initializationStatus ?? "uninitialized",
    );

    const initializationInProgress = $derived(
        ["queued", "running", "retrying"].includes(
            initializationStatus,
        ),
    );

    const status = $derived(monitoringStatus(initializationStatus));
</script>

<Frame class="min-w-0">
    <FrameHeader
        class="flex-row flex-wrap items-center justify-between gap-2 px-2.5 py-3"
    >
        <div class="flex min-w-0 items-center gap-2">
            <FrameTitle>Monitoring</FrameTitle>
            <Badge variant={status.variant}>{status.label}</Badge>
        </div>
        <div class="flex items-center gap-1.5">
            {#if cluster.monitoringResourceId}
                <Button
                    variant="outline"
                    size="sm"
                    href={clusterServiceHref(
                        cluster.id,
                        cluster.monitoringResourceId,
                    )}
                >
                    Inspect
                </Button>
            {/if}
            {#if canViewMonitoring}
                <Button
                    variant="outline"
                    size="sm"
                    onclick={() => onopendialog("monitoring")}
                >
                    Connection details
                </Button>
            {/if}
        </div>
    </FrameHeader>
    <FramePanel class="flex-1 p-0">
        {#if initializationStatus === "ready"}
            <dl class="divide-y text-sm">
                {#if cluster.retentionDays !== null}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="text-muted-foreground">
                            Retention
                        </dt>
                        <dd class="flex items-center gap-1.5">
                            {cluster.retentionDays} days
                            {#if cluster.canInitialize}
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="Edit retention"
                                    onclick={() =>
                                        onopendialog("retention")}
                                >
                                    <PencilSimple
                                        aria-hidden="true"
                                    />
                                </Button>
                            {/if}
                        </dd>
                    </div>
                {/if}
                {#if cluster.scrapeIntervalSeconds !== null}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="text-muted-foreground">
                            Scrape interval
                        </dt>
                        <dd class="flex items-center gap-1.5">
                            {cluster.scrapeIntervalSeconds} seconds
                            {#if cluster.canInitialize}
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="Edit scrape interval"
                                    onclick={() =>
                                        onopendialog(
                                            "scrape-interval",
                                        )}
                                >
                                    <PencilSimple
                                        aria-hidden="true"
                                    />
                                </Button>
                            {/if}
                        </dd>
                    </div>
                {/if}
                {#if cluster.storedMetrics !== null}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="text-muted-foreground">
                            Stored metrics
                        </dt>
                        <dd class="flex items-center gap-1.5">
                            {cluster.storedMetrics === "charted"
                                ? "Only what Clowder charts"
                                : "All metrics"}
                            {#if cluster.canInitialize}
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="Edit stored metrics"
                                    onclick={() =>
                                        onopendialog(
                                            "stored-metrics",
                                        )}
                                >
                                    <PencilSimple
                                        aria-hidden="true"
                                    />
                                </Button>
                            {/if}
                        </dd>
                    </div>
                {/if}
                {#if cluster.initializedAt}
                    <div
                        class="flex h-11 items-center justify-between gap-4 px-4"
                    >
                        <dt class="text-muted-foreground">
                            Initialized
                        </dt>
                        <dd>{formatDate(cluster.initializedAt)}</dd>
                    </div>
                {/if}
            </dl>
        {:else}
            <div class="space-y-3 p-4">
                {#if initializationStatus === "uninitialized"}
                    <p class="text-sm text-muted-foreground">
                        Initialize the monitoring stack to collect
                        cluster health, metrics, and logs. The stack
                        stays on the internal Uncloud network.
                    </p>
                    {#if cluster.canInitialize}
                        <Button
                            size="sm"
                            onclick={() => onopendialog("initialize")}
                        >
                            Initialize monitoring
                        </Button>
                    {/if}
                {:else if initializationInProgress}
                    <Alert variant="warning">
                        <CircleAlert aria-hidden="true" />
                        <AlertTitle>
                            Initialization in progress
                        </AlertTitle>
                        <AlertDescription>
                            Clowder is deploying the internal
                            services. This page checks for updates
                            automatically.
                        </AlertDescription>
                    </Alert>
                {:else if initializationStatus === "failed"}
                    <Alert variant="error">
                        <CircleAlert aria-hidden="true" />
                        <AlertTitle>Initialization failed</AlertTitle>
                        <AlertDescription class="break-words">
                            {cluster.initializationError ??
                                "The initialization worker did not provide an error message."}
                        </AlertDescription>
                    </Alert>
                    {#if retryError}
                        <Alert variant="error">
                            <AlertDescription>
                                {retryError}
                            </AlertDescription>
                        </Alert>
                    {/if}
                    {#if cluster.canInitialize}
                        <div class="flex flex-wrap gap-2">
                            <Button
                                variant="outline"
                                size="sm"
                                loading={retryPending}
                                disabled={retryPending}
                                onclick={onretry}
                            >
                                Retry initialization
                            </Button>
                            <Button
                                variant="ghost"
                                size="sm"
                                onclick={() =>
                                    onopendialog("reinitialize")}
                            >
                                Edit configuration
                            </Button>
                        </div>
                    {/if}
                {/if}
            </div>
        {/if}
    </FramePanel>
</Frame>
