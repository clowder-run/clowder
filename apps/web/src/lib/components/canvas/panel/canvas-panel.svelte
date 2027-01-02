<script lang="ts">
    import { Lazy } from "$lib/lazy.svelte";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import BucketIcon from "$lib/lunicons/BucketIcon.svelte";
    import { Button } from "$lib/components/ui/button";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import EllipsisVertical from "$lib/lunicons/MoreVerticalIcon.svelte";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import X from "$lib/lunicons/XIcon.svelte";
    import {
        parseAsBoolean,
        parseAsString,
        parseAsStringLiteral,
        useQueryState,
    } from "nuqs-svelte";
    import { cubicOut, expoOut } from "svelte/easing";
    import { prefersReducedMotion } from "svelte/motion";
    import { fly } from "svelte/transition";
    import {
        deploysFromSpec,
        type CanvasGraph,
        type CanvasResource,
        type CanvasService,
    } from "../graph";
    import { queryClient } from "$lib/api/orpc";
    import { revealInScroller } from "$lib/reveal-in-scroller";
    import { clusterImageSizes } from "./cluster-image-sizes";
    import type { DatabaseAccess } from "./database/query";
    import { getCanvasCluster } from "../context";
    import CanvasStackedPanel from "./canvas-stacked-panel.svelte";

    let {
        clusterId,
        databaseAccess,
        resource,
        services,
        selectedService,
        icon,
        changed,
        workload,
        width,
        inset,
        full,
        still,
        onclose,
    }: {
        clusterId: string;
        databaseAccess: DatabaseAccess;
        resource: CanvasResource;
        services: CanvasService[];
        selectedService: string | undefined;
        icon: string | null;
        /** Whether the resource has staged edits that are not deployed yet. */
        changed: boolean;
        /** An imported resource's workload; null on any other. */
        workload: CanvasGraph[number]["importedWorkload"];
        /** Pixel width, shared with the canvas so it can keep the opened node in view. */
        width: number;
        /** Narrow canvases hide the graph: the panel covers all of it, flush to every edge. */
        inset: boolean;
        /** The panel fills the canvas, so it rises to the top edge. */
        full: boolean;
        /** Opened by the page's link rather than a click, so it's just there. */
        still: boolean;
        onclose: () => void;
    } = $props();

    const tabs = [
        "overview",
        "files",
        "deployments",
        "tables",
        "config",
        "variables",
        "compose",
        "metrics",
        "logs",
        "terminal",
        "backups",
        "settings",
    ] as const;

    const labels: Record<(typeof tabs)[number], string> = {
        overview: "Overview",
        files: "Files",
        deployments: "Deployments",
        tables: "Tables",
        config: "Config",
        variables: "Variables",
        compose: "Compose",
        metrics: "Metrics",
        logs: "Logs",
        terminal: "Terminal",
        backups: "Backups",
        settings: "Settings",
    };

    const isBucket = $derived(resource.type === "bucket");

    // Kubernetes resources: their manifests in the Compose tab's editor, container env as Variables.
    const isManifests = $derived(resource.type === "manifests");

    // Kubernetes databases are manifests created from a template, which set the engine.
    const isPostgres = $derived(
        (resource.type === "database" || isManifests) &&
            resource.engine === "postgresql",
    );

    const cluster = getCanvasCluster();

    // Terminal and Tables run commands in pods, which the cluster's token may not be allowed to.
    const canExec = $derived(Boolean(cluster.capabilities?.exec));

    // Metrics need Clowder's monitoring components on the cluster.
    const canObserve = $derived(
        Boolean(cluster.capabilities?.observability),
    );

    const databaseInput = $derived({
        clusterId,
        projectId: resource.projectId,
        resourceId: resource.id,
    });

    // A primitive, so a refetched resource object doesn't rerun the prefetch below.
    const projectId = $derived(resource.projectId);

    // Listing the cluster's images takes seconds, so it starts when the panel opens, not with Compose.
    $effect(() => {
        // prefetchQuery ignores `enabled`, so an unknown cluster is skipped here.
        if (!isBucket && !isManifests && clusterId)
            void queryClient.prefetchQuery(
                clusterImageSizes(clusterId, projectId),
            );
    });

    // Not linked anywhere: `?showcompose=true` reveals the Compose a sandbox deploys.
    const showCompose = useQueryState(
        "showcompose",
        parseAsBoolean.withDefault(false),
    );

    // Buckets have no deployments, containers or logs of their own; only buckets hold files. A
    // sandbox's deployments are its provisioning and destroy attempts. An imported workload never
    // deploys, and its snapshot keeps no variables.
    const visibleTabs = $derived(
        isBucket
            ? (["files", "variables", "settings"] as const)
            : resource.imported
              ? (["overview", "compose", "settings"] as const)
              : isManifests
                ? ([
                      "deployments",
                      ...(isPostgres &&
                      canExec &&
                      databaseAccess.query
                          ? (["tables"] as const)
                          : []),
                      ...(isPostgres && canExec
                          ? (["config"] as const)
                          : []),
                      "variables",
                      "compose",
                      ...(canObserve ? (["metrics"] as const) : []),
                      "logs",
                      ...(canExec ? (["terminal"] as const) : []),
                      "settings",
                  ] as const)
                : resource.type === "sandbox"
                  ? showCompose.current
                      ? ([
                            "deployments",
                            "terminal",
                            "compose",
                            "settings",
                        ] as const)
                      : ([
                            "deployments",
                            "terminal",
                            "settings",
                        ] as const)
                  : tabs.filter(
                        (name) =>
                            name !== "overview" &&
                            name !== "files" &&
                            (name !== "tables" ||
                                databaseAccess.query) &&
                            ((name !== "tables" &&
                                name !== "config") ||
                                isPostgres) &&
                            (name !== "backups" ||
                                isPostgres ||
                                resource.engine === "mariadb" ||
                                resource.engine === "mysql"),
                    ),
    );

    // Matches project-canvas, so Back steps through tabs and stacked logs.
    const urlOptions = {
        history: "push",
        shallow: true,
        scroll: false,
    } as const;

    const tab = useQueryState(
        "tab",
        parseAsStringLiteral(tabs).withOptions(urlOptions),
    );

    // The deployment whose logs are stacked on top of this panel.
    const deployment = useQueryState(
        "deployment",
        parseAsString.withOptions(urlOptions),
    );

    // The backup whose logs are, for a database.
    const backup = useQueryState(
        "backup",
        parseAsString.withOptions(urlOptions),
    );

    const describePods = useQueryState(
        "pods",
        parseAsBoolean.withDefault(false).withOptions(urlOptions),
    );

    const active = $derived(
        tab.current &&
            visibleTabs.some((name) => name === tab.current)
            ? tab.current
            : visibleTabs[0],
    );

    const split = $derived(
        active === "files" ||
            active === "tables" ||
            active === "deployments" ||
            active === "overview",
    );

    const fullBleed = $derived(
        active === "logs" ||
            active === "terminal" ||
            active === "deployments" ||
            active === "overview" ||
            active === "files" ||
            active === "settings" ||
            active === "config" ||
            active === "tables" ||
            active === "compose",
    );

    // Railway: the panel travels a fifth of its width while fading, settling slowly on open and leaving faster.
    const enter = $derived({
        x: width * 0.2,
        duration: still || prefersReducedMotion.current ? 0 : 400,
        easing: expoOut,
    });

    const leave = $derived({
        x: width * 0.2,
        duration: prefersReducedMotion.current ? 0 : 250,
        easing: cubicOut,
    });

    const stacked = $derived(
        Boolean(deployment.current ?? backup.current),
    );

    const edge = $derived(
        inset ? "right-0" : "right-0 rounded-tl-xl",
    );

    const bucketFiles = new Lazy(
        () => import("$lib/components/s3/bucket-files.svelte"),
    );

    const deploymentsTab = new Lazy(
        () => import("./canvas-deployments.svelte"),
    );

    const overviewTab = new Lazy(
        () => import("./canvas-imported.svelte"),
    );

    const deploymentLogs = new Lazy(
        () => import("./canvas-deployment-logs.svelte"),
    );

    const backupLogs = new Lazy(
        () => import("$lib/components/backups/backup-logs.svelte"),
    );

    const resourceLogs = new Lazy(
        () => import("./canvas-resource-logs.svelte"),
    );

    const metricsView = new Lazy(
        () =>
            import("$lib/components/projects/resource-metrics-view.svelte"),
    );

    const composeTab = new Lazy(
        () => import("./canvas-compose.svelte"),
    );

    const sandboxComposeTab = new Lazy(
        () => import("./canvas-sandbox-compose.svelte"),
    );

    const databaseConfig = new Lazy(
        () => import("./database/database-config.svelte"),
    );

    const databaseData = new Lazy(
        () => import("./database/database-data.svelte"),
    );

    const databaseStats = new Lazy(
        () => import("./database/database-stats.svelte"),
    );

    const podsDialog = new Lazy(
        () => import("./canvas-pods-dialog.svelte"),
    );

    const settingsTab = new Lazy(
        () => import("./canvas-settings.svelte"),
    );

    const backupsTab = new Lazy(
        () => import("$lib/components/backups/backups-tab.svelte"),
    );

    const terminalTab = new Lazy(
        () => import("./canvas-terminal.svelte"),
    );

    const bucketVariables = new Lazy(
        () => import("./canvas-bucket-variables.svelte"),
    );

    const manifestVariables = new Lazy(
        () => import("./canvas-manifest-variables.svelte"),
    );

    const variablesTab = new Lazy(
        () => import("./canvas-variables.svelte"),
    );

    $effect(() => {
        if (describePods.current && isManifests) podsDialog.load();
    });

    $effect(() => {
        if (deployment.current) deploymentLogs.load();
    });

    $effect(() => {
        if (backup.current) backupLogs.load();
    });

    const activeSlot = $derived.by(() => {
        switch (active) {
            case "overview":
                return overviewTab;
            case "files":
                return bucketFiles;
            case "deployments":
                return deploymentsTab;
            case "tables":
                return resource.deploymentId
                    ? databaseData
                    : undefined;
            case "config":
                return databaseConfig;
            case "variables":
                return isBucket
                    ? bucketVariables
                    : isManifests
                      ? manifestVariables
                      : variablesTab;
            case "compose":
                return resource.type === "sandbox"
                    ? sandboxComposeTab
                    : composeTab;
            case "metrics":
                return metricsView;
            case "logs":
                return resourceLogs;
            case "terminal":
                return terminalTab;
            case "backups":
                return backupsTab;
            default:
                return settingsTab;
        }
    });

    $effect(() => {
        if (
            active === "metrics" &&
            isPostgres &&
            !isManifests &&
            databaseAccess.query
        )
            databaseStats.load();

        activeSlot?.load();
    });
</script>

{#snippet resourceIcon()}
    {#if icon}
        <img
            src={icon}
            alt=""
            aria-hidden="true"
            class="size-8 shrink-0 object-contain"
        />
    {:else if isBucket}
        <BucketIcon
            class="size-8 shrink-0"
            stroke-width={1.5}
            aria-hidden="true"
        />
    {:else}
        <Box
            class="size-8 shrink-0"
            stroke-width={1.5}
            aria-hidden="true"
        />
    {/if}
{/snippet}

<!-- Railway's panel: flush right and bottom, 24px below the canvas top, only the top-left corner rounded. -->
<aside
    class={[
        "absolute bottom-0 z-10 flex translate-x-(--panel-shift) flex-col overflow-hidden border-border bg-background shadow-md/10 transition-[top] duration-300",
        full
            ? stacked
                ? "top-6"
                : "top-0"
            : stacked
              ? "top-12"
              : "top-6",
        edge,
    ]}
    style:width="{width}px"
    aria-label="{resource.name} details"
    in:fly|global={enter}
    out:fly|global={leave}
>
    <!-- A Frame: title and tabs on the muted surround, the active tab inside the inset panel. -->
    <Frame class="min-h-0 flex-1 rounded-[inherit]">
        <header
            class="flex items-center gap-4 px-4 sm:px-8 pt-5 sm:pt-8 pb-4"
        >
            {@render resourceIcon()}
            <h2
                class="min-w-0 flex-1 truncate text-2xl font-semibold"
            >
                {resource.name}
                {#if selectedService}
                    <span class="font-normal text-muted-foreground">
                        / {selectedService}
                    </span>
                {/if}
            </h2>
            {#if isManifests && !resource.imported}
                <Menu>
                    <MenuTrigger
                        class="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                        aria-label="{resource.name} actions"
                    >
                        <EllipsisVertical
                            class="size-4"
                            aria-hidden="true"
                        />
                    </MenuTrigger>
                    <MenuPopup align="end" class="min-w-40">
                        <MenuItem
                            onclick={() =>
                                void describePods.set(true)}
                        >
                            Describe pods
                        </MenuItem>
                    </MenuPopup>
                </Menu>
            {/if}
            <Button
                size="icon-sm"
                variant="ghost"
                aria-label="Close details"
                onclick={onclose}
            >
                <X class="size-4" aria-hidden="true" />
            </Button>
        </header>
        {#if isManifests && describePods.current && podsDialog.current}
            <podsDialog.current
                bind:open={
                    () => describePods.current,
                    (open) => void describePods.set(open || null)
                }
                projectId={resource.projectId}
                resourceId={resource.id}
            />
        {/if}

        <!-- Railway's tabs: 16px labels 32px apart, a 1px underline on the active one. -->
        <div
            class="no-scrollbar flex shrink-0 gap-8 overflow-x-auto px-4 sm:px-8"
            role="tablist"
            aria-label="{resource.name} sections"
        >
            {#each visibleTabs as name (name)}
                <button
                    type="button"
                    role="tab"
                    aria-selected={active === name}
                    class={[
                        "relative shrink-0 pb-3 text-base transition-colors",
                        active === name
                            ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground"
                            : "text-muted-foreground hover:text-foreground",
                    ]}
                    onclick={() => void tab.set(name)}
                    {@attach active === name && revealInScroller}
                >
                    {name === "compose" && isManifests
                        ? "Manifests"
                        : labels[name]}
                </button>
            {/each}
        </div>

        <!-- Each tab mounts only while visible; logs and metrics hold live sessions. -->
        <!-- Settings, logs, files and tables run edge to edge, like Railway's; the other tabs sit inside the panel's gutter. -->
        <FramePanel
            class={[
                "min-h-0 flex-1 bg-card p-0",
                active === "logs" ||
                active === "terminal" ||
                active === "deployments" ||
                active === "overview" ||
                active === "files" ||
                active === "tables" ||
                active === "compose"
                    ? "overflow-hidden"
                    : "overflow-y-auto",
                !fullBleed && "px-5 py-6 sm:px-8 sm:py-8",
                // Files and tables bring their own side-by-side panels, so this one steps aside.
                split &&
                    "@container rounded-none border-0 bg-transparent shadow-none before:hidden",
            ]}
            role="tabpanel"
        >
            {#if activeSlot?.error}
                <LazyError
                    error={activeSlot.error}
                    onretry={() => activeSlot.retry()}
                />
            {:else if activeSlot && !activeSlot.current}
                <div class={fullBleed ? "p-6" : ""}>
                    <Skeleton loading label="Loading tab">
                        <div class="space-y-4">
                            <p class="text-sm font-medium">
                                Section heading
                            </p>
                            <div class="space-y-2">
                                <p class="text-sm">
                                    Loading section content
                                </p>
                                <p class="text-sm">
                                    Loading additional details
                                </p>
                            </div>
                        </div>
                    </Skeleton>
                </div>
            {:else if active === "overview"}
                {#if overviewTab.current}
                    <overviewTab.current
                        {clusterId}
                        {resource}
                        {services}
                        {workload}
                    />
                {/if}
            {:else if active === "files"}
                {#if bucketFiles.current}
                    <bucketFiles.current
                        projectId={resource.projectId}
                        resourceId={resource.id}
                    />
                {/if}
            {:else if active === "deployments"}
                {#if deploymentsTab.current}
                    <deploymentsTab.current
                        {clusterId}
                        {resource}
                        {services}
                        {selectedService}
                        {icon}
                        {changed}
                    />
                {/if}
            {:else if active === "tables" && !resource.deploymentId}
                <p
                    class="px-4 py-12 text-center text-sm text-muted-foreground"
                >
                    Deploy this database to browse its tables.
                </p>
            {:else if active === "tables"}
                {#if databaseData.current}
                    <databaseData.current input={databaseInput} />
                {/if}
            {:else if active === "config"}
                {#if databaseConfig.current}
                    <databaseConfig.current
                        input={databaseInput}
                        {databaseAccess}
                    />
                {/if}
            {:else if active === "variables" && isBucket}
                {#if bucketVariables.current}
                    <bucketVariables.current {resource} />
                {/if}
            {:else if active === "variables" && isManifests}
                {#if manifestVariables.current}
                    <manifestVariables.current
                        {resource}
                        onraw={() => void tab.set("compose")}
                    />
                {/if}
            {:else if active === "variables"}
                {#if variablesTab.current}
                    <variablesTab.current {resource} />
                {/if}
            {:else if active === "compose" && resource.type === "sandbox"}
                {#if sandboxComposeTab.current}
                    <sandboxComposeTab.current
                        {resource}
                        {clusterId}
                    />
                {/if}
            {:else if active === "compose"}
                {#if composeTab.current}
                    <composeTab.current {resource} {clusterId} />
                {/if}
            {:else if active === "metrics"}
                <!-- Its query statistics are a Compose edit. -->
                {#if isPostgres && !isManifests && databaseAccess.query && databaseStats.current}
                    <div class="@container mb-10">
                        <databaseStats.current
                            canEnable={databaseAccess.write}
                            input={databaseInput}
                        />
                    </div>
                {/if}
                {#if metricsView.current}
                    <metricsView.current
                        projectId={resource.projectId}
                        resourceId={resource.id}
                    />
                {/if}
            {:else if active === "logs"}
                {#if resourceLogs.current}
                    <resourceLogs.current
                        projectId={resource.projectId}
                        resourceId={resource.id}
                        serviceName={selectedService}
                        focused={!stacked}
                    />
                {/if}
            {:else if active === "terminal"}
                <!-- A new service gets its own shell. -->
                {#key selectedService}
                    {#if terminalTab.current}
                        <terminalTab.current
                            projectId={resource.projectId}
                            resourceId={resource.id}
                            service={selectedService}
                        />
                    {/if}
                {/key}
            {:else if active === "backups"}
                {#if backupsTab.current}
                    <backupsTab.current
                        target={{
                            projectId: resource.projectId,
                            resourceId: resource.id,
                        }}
                        name={resource.name}
                    />
                {/if}
            {:else if settingsTab.current}
                <settingsTab.current {resource} {services} />
            {/if}
        </FramePanel>
    </Frame>
</aside>

{#if deployment.current}
    <CanvasStackedPanel
        label="Deployment logs"
        {width}
        {inset}
        {full}
    >
        {#key deployment.current}
            {#if deploymentLogs.error}
                <LazyError
                    error={deploymentLogs.error}
                    onretry={() => deploymentLogs.retry()}
                />
            {:else if deploymentLogs.current}
                <deploymentLogs.current
                    deploymentId={deployment.current}
                    name={resource.name}
                    {icon}
                    redeploy={!changed &&
                    deploysFromSpec(resource.type)
                        ? {
                              projectId: resource.projectId,
                              resourceId: resource.id,
                          }
                        : undefined}
                    onclose={() => void deployment.set(null)}
                    onopen={(id) => void deployment.set(id)}
                />
            {:else}
                <div class="p-6">
                    <Skeleton loading label="Loading deployment logs">
                        <div class="space-y-4">
                            <p class="text-sm font-medium">
                                Deployment logs
                            </p>
                            <div class="space-y-2">
                                <p class="font-mono text-xs">
                                    Loading log output line
                                </p>
                                <p class="font-mono text-xs">
                                    Loading log output line
                                </p>
                                <p class="font-mono text-xs">
                                    Loading log output line
                                </p>
                            </div>
                        </div>
                    </Skeleton>
                </div>
            {/if}
        {/key}
    </CanvasStackedPanel>
{/if}

{#if backup.current}
    <CanvasStackedPanel label="Backup logs" {width} {inset} {full}>
        {#if backupLogs.error}
            <LazyError
                error={backupLogs.error}
                onretry={() => backupLogs.retry()}
            />
        {:else if backupLogs.current}
            <backupLogs.current
                target={{
                    projectId: resource.projectId,
                    resourceId: resource.id,
                }}
                runId={backup.current}
                name={resource.name}
                {icon}
                onclose={() => void backup.set(null)}
            />
        {/if}
    </CanvasStackedPanel>
{/if}
