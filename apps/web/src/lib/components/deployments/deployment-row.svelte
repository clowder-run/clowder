<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import { buttonVariants } from "$lib/components/ui/button";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { jobLabels } from "$lib/deployments/labels";
    import type { DeploymentItem } from "$lib/deployments/list";
    import {
        deploymentStatusLabel,
        deploymentStatusVariant,
        isTerminalDeploymentStatus,
    } from "$lib/deployments/status";
    import { ago, deploymentDuration } from "$lib/format";
    import { imageIcon } from "$lib/resources/image-icons";
    import { cn } from "$lib/utils";
    import { createMutation } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Server from "$lib/lunicons/ServerIcon.svelte";
    import Trash from "$lib/lunicons/TrashIcon.svelte";

    let {
        deployment,
        now,
    }: { deployment: DeploymentItem; now: number } = $props();

    const commit = $derived(deployment.metadata?.commit);

    const images = $derived(Object.values(deployment.images));

    const name = $derived(
        deployment.resourceName ??
            jobLabels.get(deployment.name) ??
            deployment.name,
    );

    const logo = $derived(
        deployment.resourceIcon ?? imageIcon(images[0]),
    );

    // What shipped: a Git deploy's commit message, a Docker deploy's images.
    const shipped = $derived(
        commit?.message.split("\n")[0] || images.join(", "),
    );

    const failure = $derived(
        deployment.status === "failed" ? deployment.error : null,
    );

    const deleteId = useQueryState(
        "deleteId",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const remove = createMutation(() =>
        orpc.cluster.deleteDeployment.mutationOptions({
            onSuccess: async (_data, input) => {
                // Before the refetch, which unmounts this row and its dialog.
                await deleteId.set(null);
                queryClient.removeQueries({
                    queryKey: orpc.cluster.getDeployment.queryKey({
                        input,
                    }),
                });
                await queryClient.invalidateQueries({
                    queryKey: orpc.cluster.listAllDeployments.key(),
                });
            },
        }),
    );
</script>

<li
    class="relative flex items-center gap-3 p-3 transition-colors hover:bg-accent/50"
>
    <span
        class="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
    >
        {#if !deployment.resourceName}
            <Server class="size-5" aria-hidden="true" />
        {:else if logo}
            <img src={logo} alt="" class="size-5 object-contain" />
        {:else}
            <Box class="size-5" aria-hidden="true" />
        {/if}
    </span>

    <div class="min-w-0 flex-1">
        <p class="truncate text-sm leading-5">
            <!-- Its hit area stretches over the whole row. -->
            <a
                href="/deployments/{deployment.id}"
                class="font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            >
                {name}
            </a>
            {#if deployment.projectName}
                <span class="ms-1 text-muted-foreground">
                    {deployment.projectName}
                </span>
            {/if}
        </p>
        <p
            class={[
                "mt-1 truncate text-xs leading-5",
                failure
                    ? "text-destructive-foreground"
                    : "text-muted-foreground",
            ]}
            title={failure ?? shipped}
        >
            {#if failure}
                {failure}
            {:else}
                {#if commit}
                    <span class="me-1 font-mono">
                        {commit.sha.slice(0, 7)}
                    </span>
                {/if}
                {shipped}
            {/if}
        </p>
    </div>

    <a
        href="/clusters/{deployment.clusterId}"
        class="relative z-10 hidden w-40 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground hover:underline lg:flex"
    >
        <Server class="size-4 shrink-0" aria-hidden="true" />
        <span class="truncate">{deployment.clusterName}</span>
    </a>

    <div class="flex shrink-0 flex-col items-end gap-1 sm:w-36">
        <Badge
            variant={deployment.status === "running"
                ? "info"
                : deploymentStatusVariant(deployment.status)}
        >
            {deploymentStatusLabel(deployment.status)}
        </Badge>
        <span
            class="text-xs leading-5 whitespace-nowrap text-muted-foreground tabular-nums"
        >
            <span class="max-sm:hidden">
                {deploymentDuration(
                    deployment.createdAt,
                    deployment.finishedAt,
                    now,
                )} ·
            </span>
            <time
                datetime={deployment.createdAt.toISOString()}
                title={deployment.createdAt.toLocaleString()}
            >
                {ago(deployment.createdAt, now)}
            </time>
        </span>
    </div>

    <!-- Keeps its width without a menu, so the columns line up. -->
    <div class="relative z-10 w-8 shrink-0 sm:w-7">
        {#if isTerminalDeploymentStatus(deployment.status)}
            <Menu>
                <MenuTrigger
                    class={cn(
                        buttonVariants({
                            variant: "ghost",
                            size: "icon-sm",
                        }),
                        "text-muted-foreground hover:text-foreground",
                    )}
                    aria-label="Actions for {name}"
                >
                    <Ellipsis class="size-4" aria-hidden="true" />
                </MenuTrigger>
                <MenuPopup align="end">
                    <MenuItem
                        variant="destructive"
                        onclick={() =>
                            void deleteId.set(deployment.id)}
                    >
                        <Trash aria-hidden="true" />
                        Delete
                    </MenuItem>
                </MenuPopup>
            </Menu>
            <ConfirmDialog
                bind:open={
                    () => deleteId.current === deployment.id,
                    (open) => {
                        if (open) return;

                        void deleteId.set(null);
                        remove.reset();
                    }
                }
                title="Delete deployment?"
                description="This permanently removes the deployment and its logs. Running services are not affected."
                confirmLabel="Delete deployment"
                pending={remove.isPending}
                error={remove.error?.message}
                onconfirm={() =>
                    remove.mutate({ deploymentId: deployment.id })}
            />
        {/if}
    </div>
</li>
