<!-- Your name and picture. A picked picture is cropped here first, and saved together with the name. -->
<script lang="ts">
    import { invalidateAll } from "$app/navigation";
    import { authClient } from "$lib/api/auth-client";
    import { queryClient } from "$lib/api/orpc";
    import PersonAvatar from "$lib/components/shared/person-avatar.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        type Area,
        Cropper,
        CropperCropArea,
        CropperDescription,
        CropperImage,
    } from "$lib/components/ui/cropper";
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
    import { Slider } from "$lib/components/ui/slider";
    import { toastManager } from "$lib/components/ui/toast";
    import { onDestroy, untrack } from "svelte";

    let {
        user,
        onclose,
    }: {
        user: { name: string; image?: string | null };
        onclose: () => void;
    } = $props();

    const badImage = "Unable to use that image. Try another file.";

    const AVATAR_SIZE = 128;

    let name = $state(untrack(() => user.name));

    let image = $state(untrack(() => user.image ?? null));

    let pending = $state(false);

    let error = $state("");

    let fileInput = $state<HTMLInputElement>();

    let cropFile = $state<File | null>(null);

    let cropUrl = $state("");

    let cropArea = $state<Area | null>(null);

    let zoom = $state(1);

    const unchanged = $derived(
        name.trim() === user.name && image === (user.image ?? null),
    );

    async function save(event: SubmitEvent) {
        event.preventDefault();

        if (pending) return;
        pending = true;
        error = "";

        try {
            const result = await authClient.updateUser({
                name: name.trim(),
                image,
            });

            if (result.error) {
                error =
                    result.error.message ??
                    "Unable to update your profile.";

                return;
            }

            // The members list shows them too.
            void queryClient.invalidateQueries({
                queryKey: ["organization-members"],
            });
            await invalidateAll();
            toastManager.add({
                type: "success",
                title: "Profile updated",
            });
            onclose();
        } catch {
            error = "Unable to save your profile. Try again.";
        } finally {
            pending = false;
        }
    }

    async function pickImage(
        event: Event & { currentTarget: HTMLInputElement },
    ) {
        const file = event.currentTarget.files?.[0];
        // Clear it so picking the same file again still fires change.
        event.currentTarget.value = "";

        if (!file) return;
        error = "";

        // Decode up front: the cropper gives no signal when an image fails to load.
        try {
            (await createImageBitmap(file)).close();
        } catch {
            error = badImage;

            return;
        }

        zoom = 1;
        cropArea = null;
        cropFile = file;
        cropUrl = URL.createObjectURL(file);
    }

    function closeCrop() {
        if (cropUrl) URL.revokeObjectURL(cropUrl);
        cropFile = null;
        cropUrl = "";
    }

    // Leaving with a picture open would otherwise keep the file in memory.
    onDestroy(closeCrop);

    // Kept inline as a small WebP data URL, since Clowder has no file storage.
    async function applyCrop() {
        if (!cropFile || !cropArea) return;
        const { x, y, width, height } = cropArea;

        try {
            const bitmap = await createImageBitmap(cropFile);
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = AVATAR_SIZE;
            const context = canvas.getContext("2d");

            if (!context) throw new Error("Canvas is unavailable.");
            context.drawImage(
                bitmap,
                x,
                y,
                width,
                height,
                0,
                0,
                AVATAR_SIZE,
                AVATAR_SIZE,
            );
            bitmap.close();
            image = canvas.toDataURL("image/webp", 0.85);
        } catch {
            error = badImage;
        }

        closeCrop();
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
            <DialogTitle>
                {cropFile ? "Crop picture" : "Edit profile"}
            </DialogTitle>
        </DialogHeader>
        {#if cropFile}
            <DialogPanel class="space-y-4">
                <Cropper
                    class="h-72 rounded-lg"
                    image={cropUrl}
                    bind:zoom
                    onCropChange={(area) => (cropArea = area)}
                >
                    <CropperDescription />
                    <CropperImage />
                    <CropperCropArea class="rounded-full" />
                </Cropper>
                <Slider
                    min={1}
                    max={3}
                    step={0.1}
                    bind:value={zoom}
                    aria-label="Zoom"
                />
            </DialogPanel>
            <DialogFooter>
                <Button variant="outline" onclick={closeCrop}>
                    Back
                </Button>
                <Button disabled={!cropArea} onclick={applyCrop}>
                    Apply
                </Button>
            </DialogFooter>
        {:else}
            <form
                class="contents"
                onsubmit={save}
                aria-busy={pending}
            >
                <DialogPanel class="space-y-4">
                    <div class="flex items-center gap-4">
                        <PersonAvatar
                            name={user.name}
                            {image}
                            class="size-16"
                        />
                        <div class="flex flex-wrap gap-2">
                            <Button
                                variant="outline"
                                size="sm"
                                disabled={pending}
                                onclick={() => fileInput?.click()}
                            >
                                Upload picture
                            </Button>
                            {#if image}
                                <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={pending}
                                    onclick={() => (image = null)}
                                >
                                    Remove
                                </Button>
                            {/if}
                        </div>
                        <input
                            bind:this={fileInput}
                            type="file"
                            accept="image/*"
                            class="hidden"
                            aria-label="Profile picture"
                            onchange={pickImage}
                        />
                    </div>
                    <Field>
                        <Label for="profile-name">Full name</Label>
                        <Input
                            id="profile-name"
                            autocomplete="name"
                            bind:value={name}
                            required
                            maxlength={100}
                            pattern=".*\S.*"
                            disabled={pending}
                        />
                    </Field>
                    {#if error}
                        <Alert variant="error">
                            <AlertDescription>
                                {error}
                            </AlertDescription>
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
        {/if}
    </DialogContent>
</Dialog>
