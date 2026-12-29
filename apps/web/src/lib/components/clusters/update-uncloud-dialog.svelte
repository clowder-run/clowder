<script lang="ts">
    import { goto } from "$app/navigation";
    import { orpc } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import { createMutation } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import { UNCLOUD_VERSION } from "@clowder/uncloud/uncloud-version";

    let { clusterId }: { clusterId: string } = $props();

    const dialog = useQueryState(
        "dialog",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    // Updating runs as a deployment, so its progress is followed on the deployment page.
    const updateMutation = createMutation(() =>
        orpc.cluster.updateUncloud.mutationOptions({
            onSuccess: ({ deploymentId }) =>
                goto(`/deployments/${deploymentId}`),
        }),
    );
</script>

<ConfirmDialog
    bind:open={
        () => dialog.current === "update-uncloud",
        (value) => {
            if (value || dialog.current !== "update-uncloud") return;
            updateMutation.reset();
            void dialog.set(null);
        }
    }
    title={`Update Uncloud to ${UNCLOUD_VERSION}?`}
    description="Machines are updated one at a time, and the update stops if one doesn't come back. Your services keep running, but deployments and terminals on a machine can fail while its Uncloud restarts. Clowder can't go back to the older version."
    confirmLabel="Update"
    pending={updateMutation.isPending}
    error={updateMutation.error?.message ?? ""}
    onconfirm={() => updateMutation.mutate({ clusterId })}
/>
