<!-- CPU and memory limits of a sandbox; saving deploys it again. -->
<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import type { CanvasResource } from "../../graph";
    import LimitFields from "./limit-fields.svelte";

    let { resource }: { resource: CanvasResource } = $props();

    const input = $derived({
        projectId: resource.projectId,
        resourceId: resource.id,
    });

    // Polled while a job runs, so the fields open up again once it ends.
    const sandboxQuery = createQuery(() =>
        orpc.sandboxes.get.queryOptions({
            input,
            refetchInterval: (query) =>
                query.state.data?.status === "provisioning" ||
                query.state.data?.status === "destroying"
                    ? 3000
                    : false,
        }),
    );

    const sandbox = $derived(sandboxQuery.data);

    const limitsState = createMutation(() =>
        orpc.sandboxes.setLimits.mutationOptions({
            onSuccess: async () => {
                await queryClient.invalidateQueries({
                    queryKey: orpc.resources.listResources.key(),
                });
                await queryClient.invalidateQueries({
                    queryKey: orpc.sandboxes.key(),
                });
            },
        }),
    );

    // The limits waiting for a confirmation, and what tells the fields how it went.
    let asked = $state.raw<{
        cpus: string;
        memory: string;
        settle: (saved: boolean) => void;
    } | null>(null);

    function ask(cpus: string, memory: string) {
        limitsState.reset();

        return new Promise<boolean>((settle) => {
            asked = { cpus, memory, settle };
        });
    }

    function close(saved: boolean) {
        asked?.settle(saved);
        asked = null;
    }

    function apply() {
        if (!asked) return;

        limitsState.mutate(
            {
                ...input,
                cpus: asked.cpus ? Number(asked.cpus) : null,
                memory: asked.memory || null,
            },
            { onSuccess: () => close(true) },
        );
    }
</script>

{#if sandboxQuery.isError}
    <Alert variant="error">
        <AlertDescription>
            {sandboxQuery.error.message}
        </AlertDescription>
    </Alert>
{:else if !sandbox}
    <Skeleton loading label="Loading limits">
        <div class="h-16 rounded-md border"></div>
    </Skeleton>
{:else}
    <div>
        <LimitFields
            cpus={sandbox.cpus?.toString() ?? ""}
            memory={sandbox.memory ?? ""}
            disabled={sandbox.status !== "running" &&
                sandbox.status !== "failed"}
            save={ask}
        />
        {#if sandbox.status === "stopped"}
            <p class="mt-2 text-sm text-muted-foreground">
                Start the sandbox to change its limits.
            </p>
        {/if}
    </div>
{/if}

<ConfirmDialog
    bind:open={
        () => asked !== null,
        (open) => {
            if (!open && !limitsState.isPending) close(false);
        }
    }
    title="Change limits"
    description="The sandbox may restart in a new container, which ends its SSH sessions and keeps only the files in /root."
    confirmLabel="Change limits"
    pending={limitsState.isPending}
    error={limitsState.error?.message}
    onconfirm={apply}
/>
