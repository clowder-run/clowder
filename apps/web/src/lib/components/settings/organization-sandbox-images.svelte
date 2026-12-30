<script lang="ts">
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { FramePanel } from "$lib/components/ui/frame";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { orpc, queryClient } from "$lib/api/orpc";
    import { parseImageReference } from "@clowder/config/image-reference";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    const imagesQuery = createQuery(() =>
        orpc.sandboxes.images.list.queryOptions(),
    );

    async function refresh() {
        await queryClient.invalidateQueries({
            queryKey: orpc.sandboxes.images.list.key(),
        });
    }

    let createOpen = $state(false);

    let image = $state("");

    const valid = $derived(
        parseImageReference(image.trim()) !== null,
    );

    const createState = createMutation(() =>
        orpc.sandboxes.images.create.mutationOptions({
            onSuccess: async () => {
                createOpen = false;
                await refresh();
            },
        }),
    );

    function openCreate() {
        image = "";
        createState.reset();
        createOpen = true;
    }

    function create(event: SubmitEvent) {
        event.preventDefault();

        if (!valid || createState.isPending) return;

        createState.mutate({
            provider: "uncloud",
            image: image.trim(),
        });
    }

    let removeId = $state("");

    let removeOpen = $state(false);

    const removeState = createMutation(() =>
        orpc.sandboxes.images.remove.mutationOptions({
            onSuccess: async () => {
                removeOpen = false;
                await refresh();
            },
        }),
    );

    function askRemove(imageId: string) {
        removeId = imageId;
        removeState.reset();
        removeOpen = true;
    }
</script>

<SettingsSection
    title="Sandbox images"
    count={imagesQuery.data?.length}
    error={imagesQuery.error?.message}
    loading={imagesQuery.isPending}
>
    {#snippet actions()}
        <Button
            size="xs"
            variant="outline"
            aria-label="Add image"
            onclick={openCreate}
        >
            Add
        </Button>
    {/snippet}
    {#if imagesQuery.data}
        <FramePanel class="p-0">
            <ul class="divide-y text-sm">
                {#each imagesQuery.data as item (item.id)}
                    <li
                        class="flex min-h-11 items-center justify-between gap-3 px-3.5"
                    >
                        <span
                            class="truncate font-mono text-[13px]"
                            title={item.image}
                        >
                            {item.image}
                        </span>
                        {#if item.builtIn}
                            <Badge
                                variant="secondary"
                                class="shrink-0"
                            >
                                Built in
                            </Badge>
                        {:else}
                            <Menu>
                                <MenuTrigger
                                    class={[
                                        buttonVariants({
                                            variant: "ghost",
                                            size: "icon-sm",
                                        }),
                                        "shrink-0 text-muted-foreground",
                                    ]}
                                    aria-label="Actions for {item.image}"
                                >
                                    <Ellipsis aria-hidden="true" />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                    <MenuItem
                                        variant="destructive"
                                        onclick={() =>
                                            askRemove(item.id)}
                                    >
                                        <Trash2 aria-hidden="true" />
                                        Remove
                                    </MenuItem>
                                </MenuPopup>
                            </Menu>
                        {/if}
                    </li>
                {/each}
            </ul>
        </FramePanel>
    {/if}
</SettingsSection>

<Dialog bind:open={createOpen}>
    <DialogContent>
        <DialogHeader>
            <DialogTitle>Add sandbox image</DialogTitle>
            <DialogDescription>
                Sandboxes pin it to its digest when they're created.
                Debian and Ubuntu images work, as does any with
                <code>sshd</code>
                installed.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel>
            {#if createState.isError}
                <Alert variant="error" class="mb-4" role="alert">
                    <AlertDescription>
                        {createState.error.message}
                    </AlertDescription>
                </Alert>
            {/if}
            <form
                id="add-sandbox-image-form"
                method="POST"
                onsubmit={create}
            >
                <Field>
                    <Label for="sandbox-image-reference" required>
                        Image
                    </Label>
                    <Input
                        id="sandbox-image-reference"
                        bind:value={image}
                        class="font-mono"
                        placeholder="ubuntu:24.04"
                        autocomplete="off"
                        maxlength={255}
                        disabled={createState.isPending}
                    />
                    {#if image.trim() && !valid}
                        <FieldDescription
                            class="text-destructive-foreground"
                        >
                            Enter an image reference like
                            <code>registry/name:tag</code>
                        </FieldDescription>
                    {/if}
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                type="submit"
                form="add-sandbox-image-form"
                loading={createState.isPending}
                disabled={!valid || createState.isPending}
            >
                Add image
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

<ConfirmDialog
    bind:open={removeOpen}
    title={`Remove ${imagesQuery.data?.find(({ id }) => id === removeId)?.image ?? "this image"}?`}
    description="New sandboxes can't use it anymore. Existing ones keep running it."
    confirmLabel="Remove image"
    pending={removeState.isPending}
    error={removeState.error?.message ?? ""}
    onconfirm={() => removeState.mutate({ imageId: removeId })}
/>
