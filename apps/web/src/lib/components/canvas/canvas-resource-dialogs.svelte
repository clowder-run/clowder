<script lang="ts">
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { getCanvasCluster } from "./context";
    import type { PanelTab } from "./controls/canvas-context-menu.svelte";
    import {
        configNodeId,
        parseNodeId,
        volumeNodeId,
        type CanvasGraph,
        type CanvasResource,
    } from "./graph";

    let {
        clusterId,
        projectId,
        resources,
        graph,
        selected,
        onclose,
        onopen,
        onerror,
    }: {
        clusterId: string;
        projectId: string;
        resources: CanvasResource[];
        graph: CanvasGraph;
        /** The selected node, closed when it is deleted. */
        selected: string | null;
        onclose: () => void;
        onopen: (nodeId: string, tab: PanelTab) => void;
        /** Failures of actions that have no dialog of their own. */
        onerror: (message: string) => void;
    } = $props();

    const cluster = getCanvasCluster();

    async function refreshGraph() {
        await Promise.all([
            queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.key(),
            }),
            queryClient.invalidateQueries({
                queryKey: orpc.resources.listResources.key(),
            }),
        ]);
    }

    // A volume nobody mounts leaves the Compose draft; confirmed in an alert dialog first.
    let pendingVolumeDelete = $state<{
        resource: CanvasResource;
        volume: string;
    }>();

    let deletingVolume = $state(false);

    let volumeDeleteError = $state("");

    // A config leaves the Compose draft; confirmed in an alert dialog first, like a volume.
    let pendingConfigDelete = $state<{
        resource: CanvasResource;
        config: string;
    }>();

    let deletingConfig = $state(false);

    let configDeleteError = $state("");

    // Railway's "Redeploy": recreates the containers from the live config, even when nothing changed.
    let pendingRedeploy = $state<CanvasResource>();

    let redeploying = $state(false);

    let redeployError = $state("");

    let pendingStop = $state<CanvasResource>();

    let stopping = $state(false);

    let stopError = $state("");

    // An imported workload leaves the canvas at once: nothing in the cluster changes, so nothing is staged.
    let pendingImportedRemove = $state<CanvasResource>();

    let removingImported = $state(false);

    let importedRemoveError = $state("");

    export function askRemoveVolume(nodeId: string) {
        const { resourceId, volume } = parseNodeId(nodeId);

        const resource = resources.find(
            (item) => item.id === resourceId,
        );

        if (!resource || !volume) return;

        pendingVolumeDelete = { resource, volume };
        volumeDeleteError = "";
    }

    export function askRemoveConfig(nodeId: string) {
        const { resourceId, config } = parseNodeId(nodeId);

        const resource = resources.find(
            (item) => item.id === resourceId,
        );

        if (!resource || !config) return;

        pendingConfigDelete = { resource, config };
        configDeleteError = "";
    }

    export function askRedeploy(resourceId: string) {
        pendingRedeploy = resources.find(
            (resource) => resource.id === resourceId,
        );
        redeployError = "";
    }

    export function askStop(resourceId: string) {
        pendingStop = resources.find(
            (resource) => resource.id === resourceId,
        );
        stopError = "";
    }

    export function askRemoveImported(resourceId: string) {
        pendingImportedRemove = resources.find(
            (resource) => resource.id === resourceId,
        );
        importedRemoveError = "";
    }

    // Starting needs no confirmation; a failure goes to the canvas notice.
    export async function start(resourceId: string) {
        try {
            await setRunning(resourceId, true);
        } catch (error) {
            onerror(
                error instanceof Error
                    ? error.message
                    : "The resource could not be started.",
            );
        }
    }

    export async function disconnectVolume(nodeId: string) {
        const { resourceId, volume = "" } = parseNodeId(nodeId);

        const services =
            graph
                .find((entry) => entry.id === resourceId)
                ?.volumes.find((item) => item.name === volume)
                ?.services ?? [];

        try {
            for (const service of services)
                await client.resources.detachVolume({
                    projectId,
                    resourceId,
                    volume,
                    service,
                });
        } catch (error) {
            onerror(
                error instanceof Error
                    ? error.message
                    : "The volume could not be disconnected.",
            );
        }

        await refreshGraph();
    }

    export async function disconnectConfig(nodeId: string) {
        const { resourceId, config = "" } = parseNodeId(nodeId);

        const services =
            graph
                .find((entry) => entry.id === resourceId)
                ?.configs.find((item) => item.name === config)
                ?.services ?? [];

        try {
            for (const service of services)
                await client.resources.detachConfig({
                    projectId,
                    resourceId,
                    config,
                    service,
                });
        } catch (error) {
            onerror(
                error instanceof Error
                    ? error.message
                    : "The config could not be disconnected.",
            );
        }

        await refreshGraph();
    }

    async function deleteVolume() {
        if (!pendingVolumeDelete) return;

        const { resource, volume } = pendingVolumeDelete;

        deletingVolume = true;
        volumeDeleteError = "";

        try {
            // A volume card is the volume itself; any other is staged out of a Compose file.
            if (resource.type === "volume")
                await client.volumes.remove({
                    projectId,
                    resourceId: resource.id,
                });
            else
                await client.resources.deleteVolume({
                    projectId,
                    resourceId: resource.id,
                    volume,
                });

            if (selected === volumeNodeId(resource.id, volume))
                onclose();

            pendingVolumeDelete = undefined;
            await refreshGraph();
        } catch (error) {
            volumeDeleteError =
                error instanceof Error
                    ? error.message
                    : "The volume could not be deleted.";
        } finally {
            deletingVolume = false;
        }
    }

    async function deleteConfig() {
        if (!pendingConfigDelete) return;

        const { resource, config } = pendingConfigDelete;

        deletingConfig = true;
        configDeleteError = "";

        try {
            await client.resources.deleteConfig({
                projectId,
                resourceId: resource.id,
                config,
            });

            if (selected === configNodeId(resource.id, config))
                onclose();

            pendingConfigDelete = undefined;
            await refreshGraph();
        } catch (error) {
            configDeleteError =
                error instanceof Error
                    ? error.message
                    : "The config could not be deleted.";
        } finally {
            deletingConfig = false;
        }
    }

    // Deletes only the resource: Clowder never applies anything for an imported workload.
    async function removeImported() {
        if (!pendingImportedRemove) return;

        const resourceId = pendingImportedRemove.id;

        removingImported = true;
        importedRemoveError = "";

        try {
            await client.resources.deleteResource({
                projectId,
                resourceIds: [resourceId],
            });

            if (
                selected &&
                parseNodeId(selected).resourceId === resourceId
            )
                onclose();

            pendingImportedRemove = undefined;
            await Promise.all([
                refreshGraph(),
                // The import dialog shows which project each workload is in.
                queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listWorkloads.key(),
                }),
            ]);
        } catch (error) {
            importedRemoveError =
                error instanceof Error
                    ? error.message
                    : "It could not be removed from the canvas.";
        } finally {
            removingImported = false;
        }
    }

    async function redeployResource() {
        if (!pendingRedeploy) return;

        const resourceId = pendingRedeploy.id;

        redeploying = true;
        redeployError = "";

        try {
            await client.resources.deploy({
                projectId,
                resourceId,
                recreate: true,
                // A redeploy never commits edits to Git.
                commit: false,
            });

            pendingRedeploy = undefined;
            onopen(resourceId, "deployments");
            await Promise.all([
                queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listAllDeployments.key(),
                }),
                refreshGraph(),
            ]);
        } catch (error) {
            redeployError =
                error instanceof Error
                    ? error.message
                    : "The resource could not be redeployed.";
        } finally {
            redeploying = false;
        }
    }

    // Stops or starts the containers in place; the next deploy starts stopped ones again.
    async function setRunning(resourceId: string, running: boolean) {
        await client.resources.setRunning({
            clusterId,
            projectId,
            resourceId,
            running,
        });
        await Promise.all([
            queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectContainers.key(),
            }),
            queryClient.invalidateQueries({
                queryKey: orpc.resources.getContainers.key(),
            }),
        ]);
    }

    async function stop() {
        if (!pendingStop) return;

        stopping = true;
        stopError = "";

        try {
            await setRunning(pendingStop.id, false);
            pendingStop = undefined;
        } catch (error) {
            stopError =
                error instanceof Error
                    ? error.message
                    : "The resource could not be stopped.";
        } finally {
            stopping = false;
        }
    }
</script>

{#if pendingVolumeDelete}
    <ConfirmDialog
        bind:open={
            () => pendingVolumeDelete !== undefined,
            (open) => {
                if (!open && !deletingVolume)
                    pendingVolumeDelete = undefined;
            }
        }
        title={`Delete ${pendingVolumeDelete.volume}?`}
        description={pendingVolumeDelete.resource.type !== "volume"
            ? "It is unmounted from its services and leaves the Compose file on the next deploy. The data stays on the machines."
            : cluster.kubernetes
              ? "Its PersistentVolumeClaim and data are deleted from the cluster. This can't be undone."
              : "Its data is deleted from every machine it's on. This can't be undone."}
        confirmLabel="Delete volume"
        pending={deletingVolume}
        error={volumeDeleteError}
        onconfirm={() => void deleteVolume()}
    />
{/if}

{#if pendingConfigDelete}
    <ConfirmDialog
        bind:open={
            () => pendingConfigDelete !== undefined,
            (open) => {
                if (!open && !deletingConfig)
                    pendingConfigDelete = undefined;
            }
        }
        title={`Delete ${pendingConfigDelete.config}?`}
        description="It is unmounted from its services and leaves the Compose file on the next deploy."
        confirmLabel="Delete config"
        pending={deletingConfig}
        error={configDeleteError}
        onconfirm={() => void deleteConfig()}
    />
{/if}

{#if pendingRedeploy}
    <ConfirmDialog
        bind:open={
            () => pendingRedeploy !== undefined,
            (open) => {
                if (!open && !redeploying)
                    pendingRedeploy = undefined;
            }
        }
        title={`Redeploy ${pendingRedeploy.name}?`}
        description="Its containers are recreated from the live configuration, even if nothing changed. Services may be briefly unavailable while they restart."
        confirmLabel="Redeploy"
        pending={redeploying}
        error={redeployError}
        onconfirm={() => void redeployResource()}
    />
{/if}

{#if pendingImportedRemove}
    <ConfirmDialog
        bind:open={
            () => pendingImportedRemove !== undefined,
            (open) => {
                if (!open && !removingImported)
                    pendingImportedRemove = undefined;
            }
        }
        title={`Remove ${pendingImportedRemove.name} from the canvas?`}
        description="It keeps running in the cluster as it is. You can import it again from the cluster's page."
        confirmLabel="Remove"
        pending={removingImported}
        error={importedRemoveError}
        onconfirm={() => void removeImported()}
    />
{/if}

{#if pendingStop}
    <ConfirmDialog
        bind:open={
            () => pendingStop !== undefined,
            (open) => {
                if (!open && !stopping) pendingStop = undefined;
            }
        }
        title={`Stop ${pendingStop.name}?`}
        description="Its containers stop and it goes offline until you start it again. Deploying it again also starts it."
        confirmLabel="Stop"
        pending={stopping}
        error={stopError}
        onconfirm={() => void stop()}
    />
{/if}
