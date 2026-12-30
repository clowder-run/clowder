<script lang="ts">
    import { page } from "$app/state";
    import { ORPCError } from "@orpc/client";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { Button } from "$lib/components/ui/button";
    import { Checkbox } from "$lib/components/ui/checkbox";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import { isTerminalDeploymentStatus } from "$lib/deployments/status";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import type { CanvasResource } from "../graph";
    import ChangesDialog from "./changes-dialog.svelte";

    let {
        projectId,
        changes,
    }: {
        projectId: string;
        /** Resources with saved changes that are not live, and the running services deploying them removes. */
        changes: {
            resource: CanvasResource;
            removed: string[];
            pendingDelete: boolean;
        }[];
    } = $props();

    const deletions = $derived(
        changes.filter(({ pendingDelete }) => pendingDelete),
    );

    const removals = $derived(
        changes.flatMap(({ resource, removed, pendingDelete }) =>
            pendingDelete
                ? []
                : removed.map(
                      (service) => `${service} (${resource.name})`,
                  ),
        ),
    );

    const deletedNames = $derived(
        deletions.map(({ resource }) => resource.name).join(", "),
    );

    const confirmTitle = $derived(
        deletions.length
            ? `Deploy and delete ${deletions.length === 1 ? deletedNames : `${deletions.length} resources`}?`
            : `Deploy and remove ${removals.length === 1 ? "a service" : `${removals.length} services`}?`,
    );

    const confirmDescription = $derived(
        [
            deletions.length &&
                `Deleting ${deletedNames} removes ${deletions.length === 1 ? "its services from the cluster and its" : "their services from the cluster and their"} deployment history. This can't be undone.`,
            deletions.some(
                ({ resource }) => resource.type === "bucket",
            ) &&
                "Buckets have their keys revoked and are deleted if empty.",
            removals.length &&
                `Deploying stops and removes ${removals.join(", ")}, which the Compose file no longer has.`,
            "Volumes are kept.",
        ]
            .filter(Boolean)
            .join(" "),
    );

    // Railway's "Details": the diffs behind the count, in the URL like other canvas dialogs.
    const details = useQueryState(
        "changes",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    let confirming = $state(false);

    let conflicted = $state(false);

    // Off ships Git-backed edits as overrides; public repositories never take commits.
    let commit = $state(false);

    const committable = $derived(
        changes.some(
            ({ resource, pendingDelete }) =>
                !pendingDelete && resource.gitCommittable,
        ),
    );

    let deploying = $state(false);

    let error = $state("");

    let discarding = $state(false);

    let discardOpen = $state(false);

    let discardError = $state("");

    // Only a ready cleanup lets the rest start: a failed or cancelled one may leave a moved
    // service running on the volume its new resource is about to use.
    async function finished(deploymentId: string, name: string) {
        for (;;) {
            const deployment = await client.cluster.getDeployment({
                deploymentId,
            });

            if (deployment.status === "ready") return;

            if (isTerminalDeploymentStatus(deployment.status))
                throw new Error(
                    `${name} was ${deployment.status === "cancelled" ? "cancelled" : "not deployed"}, so the other changes were not deployed.`,
                );

            await new Promise((resolve) => setTimeout(resolve, 1500));
        }
    }

    // Removing services is confirmed first, from the bar or from the details dialog.
    function startDeploy() {
        error = "";

        if (removals.length || deletions.length) confirming = true;
        else void deploy();
    }

    // Resources that drop services go first and finish before the rest start: a service moved to
    // another resource keeps its volume, and two containers must never run on it at once.
    async function deploy(force = false) {
        deploying = true;
        error = "";

        const deploys = changes.filter(
            ({ pendingDelete }) => !pendingDelete,
        );

        const losing = deploys.filter(
            ({ removed }) => removed.length,
        );

        const rest = deploys.filter(({ removed }) => !removed.length);

        try {
            // Deleted first, so their services are gone before anything moved out of them starts.
            // One batch, so resources that reference each other don't block each other. Buckets
            // go after it, since the apps reading them must be gone first.
            const resourceIds = deletions.flatMap(({ resource }) =>
                resource.type === "bucket" ||
                resource.type === "sandbox"
                    ? []
                    : [resource.id],
            );

            const buckets = deletions.flatMap(({ resource }) =>
                resource.type === "bucket" ? [resource] : [],
            );

            // Their CONFLICTs (still referenced, deploying) are not the Git one handled below.
            if (resourceIds.length)
                await client.resources
                    .deleteResource({ projectId, resourceIds })
                    .catch((cause) => {
                        throw new Error(
                            cause instanceof Error
                                ? cause.message
                                : "The resources could not be deleted.",
                        );
                    });

            // A bucket revokes its provider keys in a background job, which then removes it.
            for (const bucket of buckets)
                await client.buckets
                    .remove({ projectId, resourceId: bucket.id })
                    .catch((cause) => {
                        throw new Error(
                            cause instanceof Error
                                ? cause.message
                                : `${bucket.name} could not be deleted.`,
                        );
                    });

            // A sandbox's DestroySandbox job removes its container, then the resource.
            for (const { resource } of deletions)
                if (resource.type === "sandbox")
                    await client.sandboxes
                        .destroy({
                            projectId,
                            resourceId: resource.id,
                            // The dialog promises that volumes are kept.
                            deleteVolume: false,
                        })
                        .catch((cause) => {
                            throw new Error(
                                cause instanceof Error
                                    ? cause.message
                                    : `${resource.name} could not be destroyed.`,
                            );
                        });

            for (const { resource } of losing) {
                const { id } = await client.resources.deploy({
                    projectId,
                    resourceId: resource.id,
                    force,
                    commit: commit && resource.gitCommittable,
                });

                if (rest.length) await finished(id, resource.name);
            }

            // With commit on, the deploy itself commits Git-backed drafts to their branch.
            for (const { resource } of rest)
                await client.resources.deploy({
                    projectId,
                    resourceId: resource.id,
                    force,
                    commit: commit && resource.gitCommittable,
                });

            confirming = false;
            conflicted = false;
        } catch (cause) {
            // Only a moved branch can be forced; other CONFLICTs (an active deployment) show as errors.
            if (
                cause instanceof ORPCError &&
                cause.data?.gitMoved === true
            ) {
                confirming = false;
                conflicted = true;

                return;
            }

            error =
                cause instanceof Error
                    ? cause.message
                    : "Deploy failed.";
        } finally {
            deploying = false;
            await queryClient.invalidateQueries({
                queryKey: orpc.resources.listResources.key(),
            });
            await queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.key(),
            });
        }
    }

    // Every staged resource goes back to its last deploy; one that never deployed is removed.
    async function discard() {
        discarding = true;
        discardError = "";

        try {
            await client.resources.discardChanges({
                projectId,
                resourceIds: changes.map(
                    ({ resource }) => resource.id,
                ),
            });

            discardOpen = false;
            details.current = false;
        } catch (cause) {
            discardError =
                cause instanceof Error
                    ? cause.message
                    : "Discard failed.";
        } finally {
            discarding = false;
            await queryClient.invalidateQueries({
                queryKey: orpc.resources.key(),
            });
        }
    }

    function startDiscard() {
        discardError = "";
        discardOpen = true;
    }
</script>

<!-- Railway's staged-changes bar: what is saved but not live yet, and one button to ship it.
     It lives in the page header, so the resource panel never covers it. -->
<div
    class="flex items-center gap-2 text-sm @max-xl:justify-between"
    role="status"
>
    <!-- The count opens the details: what is live next to what Deploy ships. -->
    <Button
        size="sm"
        variant="ghost"
        title={changes
            .map(({ resource }) => resource.name)
            .join(", ")}
        onclick={() => (details.current = true)}
    >
        {changes.length}
        {changes.length === 1 ? "change" : "changes"}
    </Button>
    {#if error && !confirming}
        <span
            class="min-w-0 max-w-44 truncate text-destructive-foreground sm:max-w-60"
            title={error}
        >
            {error}
        </span>
    {/if}

    <!-- Narrow headers drop it; the details dialog can discard too. -->
    <Button
        size="sm"
        variant="ghost"
        class="text-muted-foreground @max-3xl:hidden"
        disabled={deploying || discarding}
        onclick={startDiscard}
    >
        Discard
    </Button>

    <!-- Narrow headers drop it too; the details dialog has the same checkbox. -->
    {#if committable}
        <label
            class="flex cursor-pointer items-center gap-2 text-muted-foreground @max-3xl:hidden"
        >
            <Checkbox
                checked={commit}
                disabled={deploying}
                onCheckedChange={(next) => (commit = next)}
            />
            Commit to Git
        </label>
    {/if}

    <Button
        size="sm"
        loading={deploying}
        disabled={deploying}
        onclick={startDeploy}
    >
        Deploy
    </Button>
</div>

<ChangesDialog
    bind:open={details.current}
    {projectId}
    {changes}
    {deploying}
    {committable}
    bind:commit
    ondeploy={() => {
        details.current = false;
        startDeploy();
    }}
    ondiscard={startDiscard}
/>

<ConfirmDialog
    bind:open={discardOpen}
    title="Discard {changes.length === 1
        ? 'this change'
        : `${changes.length} changes`}?"
    description="Each resource goes back to what it last deployed, staged deletions are undone, and resources that were never deployed are removed. This can't be undone."
    confirmLabel="Discard changes"
    pending={discarding}
    error={discardError}
    onconfirm={() => void discard()}
/>

<ConfirmDialog
    bind:open={confirming}
    title={confirmTitle}
    description={confirmDescription}
    confirmLabel="Deploy"
    pending={deploying}
    {error}
    onconfirm={() => void deploy()}
/>

<ConfirmDialog
    bind:open={conflicted}
    title="Git branch changed"
    description="New commits changed a resource's files since you saved these changes. With Commit to Git on, deploying anyway commits yours on top of them. Otherwise yours ship as overrides, without a commit."
    confirmLabel="Deploy anyway"
    pending={deploying}
    onconfirm={() => void deploy(true)}
/>
