<script lang="ts">
    import { afterNavigate } from "$app/navigation";
    import { page } from "$app/state";
    import { projectHref } from "$lib/api/hrefs";
    import { orpc } from "$lib/api/orpc";
    import { Lazy } from "$lib/lazy.svelte";
    import LazyError from "$lib/components/shared/lazy-error.svelte";
    import LazyView from "$lib/components/shared/lazy-view.svelte";
    import ClusterStatusBadge from "$lib/components/clusters/cluster-status-badge.svelte";
    import GitStatusBadge from "$lib/components/connections/git-status-badge.svelte";
    import S3StatusBadge from "$lib/components/s3/s3-status-badge.svelte";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Separator } from "$lib/components/ui/separator";
    import {
        SidebarInset,
        SidebarProvider,
        SidebarTrigger,
    } from "$lib/components/ui/sidebar";
    import {
        observabilityHref,
        observabilityView,
    } from "$lib/observability/navigation";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import Pulse from "$lib/lunicons/ActivityIcon.svelte";
    import { onMount } from "svelte";
    import BreadcrumbTrail, {
        type Crumb,
    } from "./breadcrumb-trail.svelte";
    import { setHeaderActions } from "./header-actions";
    import ProjectSwitcher from "./project-switcher.svelte";
    import { isProjectView, sectionTitle } from "./nav-sections";

    import type { Snippet } from "svelte";

    let {
        children,
        sidebar,
        fullWidth = false,
        fullHeight = false,
        bleed = false,
        scroller = $bindable(),
    }: {
        children: Snippet;
        sidebar: Snippet;
        fullWidth?: boolean;
        fullHeight?: boolean;
        /** The page fills the card edge to edge and scrolls itself. */
        bleed?: boolean;
        scroller?: HTMLElement;
    } = $props();

    const headerActions = $state<{ content?: Snippet }>({});

    setHeaderActions(headerActions);

    const pageTitle = $derived(sectionTitle(page.url.pathname));

    const monitoringView = $derived(
        observabilityView(page.url.pathname),
    );

    const deploymentId = $derived(page.params.deploymentId);

    // On a project detail route, show Projects › <name> in the header.
    // The projects list is shared from the TanStack cache, so this does not
    // trigger an extra request when the detail page loads it too.
    const projectId = $derived(page.params.projectId);

    const isProjectDetail = $derived(
        page.url.pathname.startsWith("/projects/") &&
            Boolean(projectId),
    );

    const isProjectScope = $derived(Boolean(projectId));

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId: projectId ?? "" },
            enabled: isProjectDetail || isProjectScope,
        }),
    );

    const project = $derived(projectQuery.data);

    const projectName = $derived(project?.name);

    const editProjectOpen = useQueryState(
        "editProject",
        parseAsBoolean.withDefault(false),
    );

    const isCreate = $derived(
        page.route.id?.startsWith(
            "/(app)/projects/[projectId]/create",
        ) === true,
    );

    const createSource = $derived(page.params.source);

    const createTemplatesQuery = createQuery(() =>
        orpc.resources.listTemplates.queryOptions({
            enabled:
                isCreate &&
                Boolean(createSource) &&
                createSource !== "compose" &&
                createSource !== "git",
        }),
    );

    const createSourceLabel = $derived.by(() => {
        if (
            page.route.id ===
            "/(app)/projects/[projectId]/create/bucket"
        )
            return "S3 bucket";

        if (!createSource) return undefined;

        if (createSource === "compose") return "Compose";

        if (createSource === "git") return "Compose from Git";

        if (!createTemplatesQuery.data) return "…";

        // An unknown template shows its slug; the page explains it was not found.
        return (
            createTemplatesQuery.data.find(
                (t) => t.appId === createSource,
            )?.name ?? createSource
        );
    });

    const clusterId = $derived(page.params.clusterId);

    const clusterServiceId = $derived(
        page.route.id ===
            "/(app)/clusters/[clusterId]/services/[resourceId]"
            ? page.params.resourceId
            : undefined,
    );

    const isClusterDetail = $derived(
        page.url.pathname.startsWith("/clusters/") &&
            Boolean(clusterId),
    );

    const clusterQuery = createQuery(() =>
        orpc.cluster.getCluster.queryOptions({
            input: { clusterId: clusterId ?? "" },
            enabled: isClusterDetail,
        }),
    );

    const clusterName = $derived(clusterQuery.data?.name);

    const clusterServiceQuery = createQuery(() =>
        orpc.resources.getResource.queryOptions({
            input: {
                projectId: clusterQuery.data?.internalProjectId ?? "",
                resourceId: clusterServiceId ?? "",
            },
            enabled:
                Boolean(clusterServiceId) &&
                Boolean(clusterQuery.data?.internalProjectId),
        }),
    );

    const clusterServiceName = $derived(
        clusterServiceQuery.data?.name,
    );

    const connectionId = $derived(page.params.connectionId);

    const isS3ConnectionDetail = $derived(
        page.url.pathname.startsWith("/s3/") && Boolean(connectionId),
    );

    const s3ConnectionQuery = createQuery(() =>
        orpc.s3.get.queryOptions({
            input: { connectionId: connectionId ?? "" },
            enabled: isS3ConnectionDetail,
        }),
    );

    const s3ConnectionName = $derived(s3ConnectionQuery.data?.name);

    const isGitConnectionDetail = $derived(
        page.url.pathname.startsWith("/git/") &&
            Boolean(connectionId),
    );

    const gitConnectionsQuery = createQuery(() =>
        orpc.connections.list.queryOptions({
            enabled: isGitConnectionDetail,
        }),
    );

    const gitConnectionName = $derived(
        gitConnectionsQuery.data?.connections.find(
            (connection) => connection.id === connectionId,
        )?.name,
    );

    const adminPages = new Map([
        ["/admin/users", "Users"],
        ["/admin/organizations", "Organizations"],
        ["/admin/audit", "Audit log"],
        ["/admin/settings", "Settings"],
    ]);

    const adminPage = $derived(adminPages.get(page.url.pathname));

    const trail = $derived.by((): Crumb[] => {
        const shortId = deploymentId?.slice(0, 8) ?? "";

        if (deploymentId)
            return [
                { label: "Deployments", href: "/deployments" },
                { label: shortId, mono: true },
            ];

        if (isClusterDetail && clusterServiceId)
            return [
                { label: "Clusters", href: "/clusters" },
                {
                    label: clusterName ?? "…",
                    href: `/clusters/${clusterId}`,
                },
                { label: clusterServiceName ?? "…" },
            ];

        if (isClusterDetail)
            return [
                { label: "Clusters", href: "/clusters" },
                { label: clusterName ?? "…" },
            ];

        if (isS3ConnectionDetail)
            return [
                { label: "S3 connections", href: "/s3" },
                { label: s3ConnectionName ?? "…" },
            ];

        if (isGitConnectionDetail)
            return [
                { label: "Git connections", href: "/git" },
                { label: gitConnectionName ?? "…" },
            ];

        if (isProjectDetail)
            return [
                { label: "Projects", href: "/projects" },
                {
                    label: projectName ?? "…",
                    href: projectHref(projectId ?? ""),
                    title: project?.description ?? undefined,
                },
                {
                    label: "New resource",
                    href: `/projects/${projectId}/create`,
                },
                ...(createSourceLabel
                    ? [{ label: createSourceLabel }]
                    : []),
            ];

        if (monitoringView)
            return [
                {
                    label: "Observability",
                    href: observabilityHref(
                        "/observability",
                        page.url,
                    ),
                },
                { label: monitoringView.title },
            ];

        if (
            page.url.pathname === "/admin" ||
            page.url.pathname.startsWith("/admin/")
        )
            return adminPage
                ? [
                      { label: "Admin", href: "/admin" },
                      { label: adminPage },
                  ]
                : [{ label: "Admin" }];

        return [{ label: pageTitle }];
    });

    const projectView = $derived(isProjectView(page.route.id));

    let contentContainer = $state<HTMLDivElement>();

    let contentWidth = $state(0);

    // The panel, the gap and the 900px under which the canvas turns into its phone list.
    const dockedActivityWidth = 320 + 8 + 900;

    // Open state lives in the URL, so it survives switching between the project's views.
    const activityOpen = useQueryState(
        "activity",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    const projectActivity = new Lazy(
        () =>
            import("$lib/components/projects/project-activity.svelte"),
    );

    const editProjectDialog = new Lazy(
        () =>
            import("$lib/components/projects/edit-project-dialog.svelte"),
    );

    $effect(() => {
        if (projectView && projectId && activityOpen.current)
            projectActivity.load();
    });

    $effect(() => {
        if (project && editProjectOpen.current)
            editProjectDialog.load();
    });

    $effect(() => {
        if (
            !contentContainer ||
            !projectView ||
            !activityOpen.current
        )
            return;

        contentWidth = contentContainer.clientWidth;

        const observer = new ResizeObserver((entries) => {
            const entry = entries[0];

            if (entry) contentWidth = entry.contentRect.width;
        });

        observer.observe(contentContainer);

        return () => observer.disconnect();
    });

    afterNavigate(({ from, to, type }) => {
        if (
            scroller &&
            type !== "popstate" &&
            from?.url.pathname !== to?.url.pathname
        ) {
            scroller.scrollTop = 0;
        }
    });

    let sidebarOpen = $state(page.data.sidebarOpen ?? true);

    // Starts collapsed to leave the canvas the room; opening it there isn't remembered.
    let projectSidebarOpen = $state(false);

    // The toggle is client-only; keep it disabled until hydration so a fast
    // click can't land on an inert button.
    let ready = $state(false);

    onMount(() => {
        ready = true;
    });
</script>

<!-- How the page's cluster or connection is doing, beside its name. -->
{#snippet status()}
    {#if isClusterDetail && !clusterServiceId && clusterQuery.data}
        <ClusterStatusBadge
            status={clusterQuery.data.diagnostics?.status}
        />
    {:else if isGitConnectionDetail && gitConnectionName}
        <GitStatusBadge connectionId={connectionId ?? ""} />
    {:else if isS3ConnectionDetail && s3ConnectionQuery.data}
        <S3StatusBadge
            status={s3ConnectionQuery.data.lastTestStatus}
        />
    {/if}
{/snippet}

<SidebarProvider
    bind:open={
        () => (projectView ? projectSidebarOpen : sidebarOpen),
        (open) => {
            if (projectView) projectSidebarOpen = open;
            else sidebarOpen = open;
        }
    }
    persist={!projectView}
    class="h-dvh min-h-0"
>
    {@render sidebar()}
    <SidebarInset class="min-h-0">
        <!-- A container, so centred actions adapt to the room the sidebar leaves. -->
        <header
            class="@container relative flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2"
        >
            <!-- The trail takes the spare room and truncates first; actions only drop to their own row when even a short trail would not fit. -->
            <div
                class={[
                    "flex flex-[999_1_0%] items-center gap-2",
                    // A sub-page's trail starts with a menu of its parents, which needs room too.
                    !projectView && trail.length > 1
                        ? "min-w-32"
                        : "min-w-20",
                    // Leaves the middle to the canvas's centered staged changes.
                    projectView &&
                        bleed &&
                        "@5xl:max-w-[calc(50%-13rem)]",
                ]}
            >
                <SidebarTrigger disabled={!ready} />
                <Separator
                    orientation="vertical"
                    class="mx-2 h-4 max-sm:hidden"
                />
                {#if projectView}
                    <ProjectSwitcher />
                    <span
                        class="text-muted-foreground select-none"
                        aria-hidden="true"
                    >
                        /
                    </span>
                    <LazyView
                        load={() =>
                            import("./environment-switcher.svelte")}
                    >
                        {#snippet children(EnvironmentSwitcher)}
                            <EnvironmentSwitcher />
                        {/snippet}
                    </LazyView>
                {:else}
                    <BreadcrumbTrail {trail} trailing={status} />
                {/if}
            </div>
            {#if headerActions.content || projectView}
                <!-- Grows to the full width once it wraps onto its own row. -->
                <div
                    class={[
                        "flex max-w-full shrink-0 grow flex-wrap items-center justify-end gap-2",
                        // Narrow canvas headers lay the actions out themselves, so staged changes get their own row.
                        projectView && "@max-xl:contents",
                    ]}
                >
                    {@render headerActions.content?.()}
                    {#if projectView}
                        <Button
                            size="icon-sm"
                            variant={activityOpen.current
                                ? "secondary"
                                : "ghost"}
                            aria-label="Activity"
                            title="Activity"
                            aria-pressed={activityOpen.current}
                            disabled={!ready}
                            onclick={() =>
                                void activityOpen.set(
                                    activityOpen.current
                                        ? null
                                        : true,
                                )}
                        >
                            <Pulse
                                class="size-4"
                                aria-hidden="true"
                            />
                        </Button>
                    {/if}
                </div>
            {/if}
        </header>
        <!--
            The shell is a Frame: the inset is its surround, the header its FrameHeader and this its
            panel. The end padding leaves room for the 6px scrollbar gutter.
        -->
        <div
            bind:this={contentContainer}
            class="relative flex min-h-0 flex-1 gap-2"
        >
            <div
                bind:this={scroller}
                class={[
                    "relative min-h-0 min-w-0 flex-1 rounded-t-xl border-t bg-background bg-clip-padding shadow-xs/5 md:rounded-xl md:border",
                    bleed
                        ? "flex flex-col overflow-hidden"
                        : "overflow-y-auto ps-4 pe-2.5 pb-4 [scrollbar-gutter:stable]",
                    fullHeight && "xl:flex xl:flex-col",
                ]}
            >
                <div
                    class={fullWidth || bleed
                        ? "contents"
                        : "mx-auto w-full max-w-312"}
                >
                    {@render children?.()}
                </div>
            </div>
            {#if projectView && projectId && activityOpen.current}
                {#if projectActivity.error}
                    <aside
                        class={[
                            "flex w-80 shrink-0 flex-col rounded-xl border bg-background p-4 shadow-xs/5",
                            contentWidth < dockedActivityWidth &&
                                "absolute top-0 right-0 bottom-0 z-20",
                        ]}
                        aria-label="Project activity"
                    >
                        <LazyError
                            error={projectActivity.error}
                            onretry={() => projectActivity.retry()}
                        />
                    </aside>
                {:else if projectActivity.current}
                    <projectActivity.current
                        {projectId}
                        docked={contentWidth >= dockedActivityWidth}
                        onclose={() => void activityOpen.set(null)}
                    />
                {/if}
            {/if}
        </div>
    </SidebarInset>
</SidebarProvider>
{#if project}
    {#if editProjectDialog.current}
        <editProjectDialog.current
            bind:open={editProjectOpen.current}
            {project}
        />
    {:else if editProjectDialog.error && editProjectOpen.current}
        <Dialog bind:open={editProjectOpen.current}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Edit project</DialogTitle>
                </DialogHeader>
                <DialogPanel>
                    <LazyError
                        error={editProjectDialog.error}
                        onretry={() => editProjectDialog.retry()}
                    />
                </DialogPanel>
            </DialogContent>
        </Dialog>
    {/if}
{/if}
