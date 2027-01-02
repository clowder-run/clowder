<script lang="ts">
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { Input } from "$lib/components/ui/input";
    import HardDrive from "$lib/lunicons/HardDriveIcon.svelte";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import Unplug from "$lib/lunicons/UnplugIcon.svelte";
    import X from "$lib/lunicons/XIcon.svelte";
    import {
        parseAsString,
        parseAsStringLiteral,
        useQueryState,
    } from "nuqs-svelte";
    import { cubicOut, expoOut } from "svelte/easing";
    import { prefersReducedMotion } from "svelte/motion";
    import { fly } from "svelte/transition";
    import VolumeDialog from "../controls/volume-dialog.svelte";
    import BackupLogs from "$lib/components/backups/backup-logs.svelte";
    import BackupsTab from "$lib/components/backups/backups-tab.svelte";
    import {
        isVolumePath,
        VOLUME_PATH_HINT,
        type MountPath,
    } from "@clowder/uncloud/mount-input";
    import CanvasStackedPanel from "./canvas-stacked-panel.svelte";
    import CanvasVolumeMetrics from "./canvas-volume-metrics.svelte";
    import type {
        CanvasResource,
        CanvasService,
        CanvasVolume,
        VolumeTarget,
    } from "../graph";

    let {
        resource,
        volume,
        services,
        width,
        inset,
        full,
        onclose,
        onremove,
    }: {
        resource: CanvasResource;
        volume: CanvasVolume;
        services: CanvasService[];
        /** Pixel width, shared with the canvas so it can keep the opened node in view. */
        width: number;
        /** Narrow canvases hide the graph: the panel covers all of it, flush to every edge. */
        inset: boolean;
        /** The panel fills the canvas, so it rises to the top edge. */
        full: boolean;
        onclose: () => void;
        /** Asks to delete the volume; the canvas confirms it first. */
        onremove: () => void;
    } = $props();

    const tabs = ["metrics", "backups", "settings"] as const;

    const labels = {
        metrics: "Metrics",
        backups: "Backups",
        settings: "Settings",
    };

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

    // The backup whose logs are stacked on top of this panel.
    const backup = useQueryState(
        "backup",
        parseAsString.withOptions(urlOptions),
    );

    // A sandbox's volume, a volume card and a PersistentVolumeClaim have no Compose to edit, and
    // metrics read Compose names. Claims are resized and removed in their resource's Settings.
    const composed = $derived(
        resource.type !== "sandbox" &&
            resource.type !== "volume" &&
            resource.type !== "manifests",
    );

    const visibleTabs = $derived(
        composed ? tabs : (["settings"] as const),
    );

    const active = $derived(
        visibleTabs.find((name) => name === tab.current) ??
            visibleTabs[0],
    );

    let connecting = $state(false);

    let pending = $state(false);

    let error = $state("");

    // Edited paths by service and path; a field shows what is saved until it is typed in.
    let typed = $state<Record<string, string>>({});

    const targets = $derived<VolumeTarget[]>(
        services.flatMap((service) =>
            !composed || volume.services.includes(service.name)
                ? []
                : [
                      {
                          resourceId: resource.id,
                          service: service.name,
                          icon: null,
                          label:
                              services.length === 1
                                  ? resource.name
                                  : `${resource.name} / ${service.name}`,
                      },
                  ],
        ),
    );

    async function run(
        change: () => Promise<{ id: string }>,
        fallback: string,
    ) {
        pending = true;
        error = "";

        try {
            await change();
            await Promise.all([
                queryClient.invalidateQueries({
                    queryKey: orpc.resources.getProjectGraph.key(),
                }),
                queryClient.invalidateQueries({
                    queryKey: orpc.resources.listResources.key(),
                }),
            ]);

            return true;
        } catch (cause) {
            error = cause instanceof Error ? cause.message : fallback;

            return false;
        } finally {
            pending = false;
        }
    }

    const edit = $derived({
        projectId: resource.projectId,
        resourceId: resource.id,
        volume: volume.name,
    });

    async function connect(target: VolumeTarget, path: MountPath) {
        const done = await run(
            () =>
                client.resources.attachVolume({
                    ...edit,
                    service: target.service,
                    target: path,
                }),
            "The volume could not be connected.",
        );

        if (done) connecting = false;
    }

    async function remount(service: string, current: string) {
        const path = (
            typed[`${service}:${current}`] ?? current
        ).trim();

        if (path === current) {
            error = "";

            return;
        }

        if (!isVolumePath(path)) {
            error = VOLUME_PATH_HINT;

            return;
        }

        const done = await run(
            () =>
                client.resources.updateVolumeMount({
                    ...edit,
                    service,
                    target: path,
                    from: current,
                }),
            "The mount path could not be changed.",
        );

        if (done) delete typed[`${service}:${current}`];
    }

    function disconnect(service: string) {
        void run(
            () => client.resources.detachVolume({ ...edit, service }),
            "The volume could not be disconnected.",
        );
    }

    // Matches the resource panel: it travels a fifth of its width while fading.
    const enter = $derived({
        x: width * 0.2,
        duration: prefersReducedMotion.current ? 0 : 400,
        easing: expoOut,
    });

    const leave = $derived({
        x: width * 0.2,
        duration: prefersReducedMotion.current ? 0 : 250,
        easing: cubicOut,
    });

    const edge = $derived(
        inset ? "right-0" : "right-0 rounded-tl-xl border-t border-l",
    );
</script>

<aside
    class={[
        "absolute bottom-0 z-10 flex translate-x-(--panel-shift) flex-col overflow-hidden border-border bg-card shadow-md/10 transition-[top] duration-300",
        full
            ? backup.current
                ? "top-6"
                : "top-0"
            : backup.current
              ? "top-12"
              : "top-6",
        edge,
    ]}
    style:width="{width}px"
    aria-label="{volume.name} volume"
    in:fly|global={enter}
    out:fly|global={leave}
>
    <header
        class="flex items-center gap-4 px-5 sm:px-12 pt-6 sm:pt-12 pb-6"
    >
        <HardDrive
            class="size-8 shrink-0"
            stroke-width={1.5}
            aria-hidden="true"
        />
        <h2 class="min-w-0 flex-1 truncate text-2xl font-semibold">
            {volume.name}
        </h2>
        <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Close details"
            onclick={onclose}
        >
            <X class="size-4" aria-hidden="true" />
        </Button>
    </header>

    <!-- Railway's volume tabs: Metrics, Backups, then Settings. -->
    <div
        class="flex shrink-0 gap-8 border-b border-border px-5 sm:px-12"
        role="tablist"
        aria-label="{volume.name} sections"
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
            >
                {labels[name]}
            </button>
        {/each}
    </div>

    <div
        class="min-h-0 flex-1 overflow-y-auto px-5 sm:px-12 pt-8 pb-6 sm:pb-12"
        role="tabpanel"
    >
        {#if active === "metrics"}
            <CanvasVolumeMetrics
                projectId={resource.projectId}
                resourceId={resource.id}
                volume={volume.name}
                mountedBy={volume.services}
            />
        {:else if active === "backups"}
            <BackupsTab
                target={{
                    projectId: resource.projectId,
                    resourceId: resource.id,
                    volume: volume.name,
                }}
                name={volume.name}
            />
        {:else}
            <div class="space-y-10">
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                {#if volume.mounts.length > 0 || targets.length > 0}
                    <section class="space-y-4">
                        <h3 class="text-xl text-muted-foreground">
                            Connection
                        </h3>
                        {#each volume.mounts as mount (`${mount.service}:${mount.target}`)}
                            <div class="space-y-2">
                                <p class="text-sm font-semibold">
                                    Mount path
                                    {#if services.length > 1}
                                        <span
                                            class="font-normal text-muted-foreground"
                                        >
                                            · {mount.service}
                                        </span>
                                    {/if}
                                </p>
                                <div class="flex gap-2">
                                    <Input
                                        class="font-mono"
                                        aria-label="Mount path in {mount.service}"
                                        spellcheck={false}
                                        disabled={pending}
                                        readonly={!composed}
                                        bind:value={
                                            () =>
                                                typed[
                                                    `${mount.service}:${mount.target}`
                                                ] ?? mount.target,
                                            (value) =>
                                                (typed[
                                                    `${mount.service}:${mount.target}`
                                                ] = value)
                                        }
                                        onblur={() =>
                                            void remount(
                                                mount.service,
                                                mount.target,
                                            )}
                                        onkeydown={(event) => {
                                            if (event.key === "Enter")
                                                event.currentTarget.blur();
                                        }}
                                    />
                                    {#if composed}
                                        <Button
                                            variant="outline"
                                            disabled={pending}
                                            onclick={() =>
                                                disconnect(
                                                    mount.service,
                                                )}
                                        >
                                            <Unplug
                                                class="size-4"
                                                aria-hidden="true"
                                            />
                                            Disconnect
                                        </Button>
                                    {/if}
                                </div>
                            </div>
                        {/each}
                        {#if targets.length > 0}
                            <Button
                                variant="outline"
                                disabled={pending}
                                onclick={() => {
                                    error = "";
                                    connecting = true;
                                }}
                            >
                                Connect to service
                            </Button>
                        {/if}
                    </section>
                {/if}
                <!-- A sandbox's volume goes when the sandbox is destroyed, then as a card of its own. -->
                {#if resource.type !== "sandbox" && resource.type !== "manifests"}
                    <section class="space-y-4">
                        <h3
                            class="text-xl text-destructive-foreground"
                        >
                            Delete volume
                        </h3>
                        <Button
                            variant="destructive"
                            disabled={pending}
                            onclick={onremove}
                        >
                            <Trash2
                                class="size-4"
                                aria-hidden="true"
                            />
                            Delete volume
                        </Button>
                    </section>
                {/if}
            </div>
        {/if}
    </div>
</aside>

{#if backup.current}
    <CanvasStackedPanel label="Backup logs" {width} {inset} {full}>
        <BackupLogs
            target={{
                projectId: resource.projectId,
                resourceId: resource.id,
                volume: volume.name,
            }}
            runId={backup.current}
            name={volume.name}
            onclose={() => void backup.set(null)}
        />
    </CanvasStackedPanel>
{/if}

{#if connecting}
    <VolumeDialog
        {targets}
        volume={volume.name}
        {pending}
        {error}
        onsubmit={(target, path) => void connect(target, path)}
        onclose={() => (connecting = false)}
    />
{/if}
