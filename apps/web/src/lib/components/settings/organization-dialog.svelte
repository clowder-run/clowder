<script lang="ts">
    import { invalidateAll } from "$app/navigation";
    import { authClient } from "$lib/api/auth-client";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import { toastManager } from "$lib/components/ui/toast";
    import { untrack } from "svelte";

    let {
        organization,
        onclose,
    }: {
        organization: { id: string; name: string; slug: string };
        onclose: () => void;
    } = $props();

    let name = $state(untrack(() => organization.name));

    let slug = $state(untrack(() => organization.slug));

    let pending = $state(false);

    let error = $state("");

    const unchanged = $derived(
        name.trim() === organization.name &&
            slug.trim() === organization.slug,
    );

    async function save(event: SubmitEvent) {
        event.preventDefault();

        if (pending) return;
        pending = true;
        error = "";

        try {
            const result = await authClient.organization.update({
                organizationId: organization.id,
                data: { name: name.trim(), slug: slug.trim() },
            });

            if (result.error) {
                error =
                    result.error.message ??
                    "Unable to update the organization.";

                return;
            }

            await invalidateAll();
            toastManager.add({
                type: "success",
                title: "Organization updated",
            });
            onclose();
        } catch {
            error = "Unable to save the organization. Try again.";
        } finally {
            pending = false;
        }
    }
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open && !pending) onclose();
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Edit organization</DialogTitle>
        </DialogHeader>
        <form class="contents" onsubmit={save} aria-busy={pending}>
            <DialogPanel class="space-y-4">
                <Field>
                    <Label for="organization-name">Name</Label>
                    <Input
                        id="organization-name"
                        bind:value={name}
                        required
                        maxlength={100}
                        pattern=".*\S.*"
                        disabled={pending}
                    />
                </Field>
                <Field>
                    <Label for="organization-slug">Slug</Label>
                    <Input
                        id="organization-slug"
                        bind:value={slug}
                        required
                        maxlength={64}
                        pattern="[a-z0-9]+(-[a-z0-9]+)*"
                        title="Lowercase letters, numbers and dashes"
                        class="font-mono"
                        disabled={pending}
                    />
                </Field>
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
            </DialogPanel>
            <DialogFooter>
                <Button
                    type="submit"
                    disabled={unchanged}
                    loading={pending}
                >
                    Save changes
                </Button>
            </DialogFooter>
        </form>
    </DialogContent>
</Dialog>
