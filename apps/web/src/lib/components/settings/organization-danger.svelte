<script lang="ts">
    import { authClient } from "$lib/api/auth-client";
    import { Button } from "$lib/components/ui/button";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import ConfirmDialog from "./confirm-dialog.svelte";

    let {
        organization,
    }: { organization: { id: string; name: string } } = $props();

    let open = $state(false);

    let pending = $state(false);

    let error = $state("");

    async function remove() {
        if (pending) return;
        pending = true;
        error = "";

        try {
            const result = await authClient.organization.delete({
                organizationId: organization.id,
            });

            if (result.error) {
                error =
                    result.error.message ??
                    "Unable to delete the organization.";

                return;
            }

            window.location.assign("/");
        } catch {
            error = "Unable to connect. Try again.";
        } finally {
            pending = false;
        }
    }
</script>

<Frame>
    <FramePanel
        class="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
    >
        <div class="min-w-0">
            <h2 class="font-medium">Delete organization</h2>
            <p class="text-muted-foreground">
                Delete its clusters and S3 connections first.
            </p>
        </div>
        <Button
            variant="destructive-outline"
            size="sm"
            onclick={() => {
                error = "";
                open = true;
            }}
        >
            Delete organization
        </Button>
    </FramePanel>
</Frame>

<ConfirmDialog
    bind:open
    title="Delete {organization.name}?"
    description="Every member loses access, and its Git connections, API keys and settings are deleted. This can't be undone."
    confirmLabel="Delete organization"
    {pending}
    {error}
    onconfirm={remove}
/>
