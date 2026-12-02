<!-- Volumes of a manifests resource: PersistentVolumeClaims and where containers mount them. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import HardDrive from "$lib/components/shared/hard-drive-icon.svelte";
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
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        manifestVolumes,
        manifestWorkloads,
        storageBytes,
        type ManifestMount,
        type ManifestVolume,
    } from "@clowder/kubernetes/documents";
    import { createQuery } from "@tanstack/svelte-query";
    import ArrowsOut from "phosphor-svelte/lib/ArrowsOutSimpleIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import X from "phosphor-svelte/lib/XIcon";
    import { getCanvasCluster } from "../../context";
    import ManifestContainerField from "../manifest-container-field.svelte";
    import {
        addManifestVolume,
        containerKey,
        manifestContainers,
        removeManifestClaim,
        removeManifestMount,
        setClaimSize,
    } from "../manifest-edits";
    import SettingsTitle from "./settings-title.svelte";

    let {
        draft,
        readOnly,
        savingDraft,
        saveDraft,
    }: {
        draft: string;
        readOnly: boolean;
        savingDraft: boolean;
        /** Resolves to the error message, or null once saved. */
        saveDraft: (spec: string) => Promise<string | null>;
    } = $props();

    const parsed = $derived.by(() => {
        try {
            return {
                volumes: manifestVolumes(draft),
                containers: manifestContainers(
                    manifestWorkloads(draft),
                ),
                invalid: "",
            };
        } catch (cause) {
            return {
                volumes: [],
                containers: [],
                invalid:
                    cause instanceof Error
                        ? cause.message
                        : "The manifests can't be read.",
            };
        }
    });

    const cluster = getCanvasCluster();

    // Claims need a default StorageClass to be provisioned; unknown before the cluster's first check.
    const volumesOff = $derived(!cluster.capabilities?.volumes);

    const classes = createQuery(() =>
        orpc.volumes.storageClasses.queryOptions({
            input: { clusterId: cluster.id },
            enabled: !volumesOff && !readOnly,
        }),
    );

    // A claim without a class gets the default one; an empty class means none, so it can't grow.
    function expandable(volume: ManifestVolume) {
        return (
            classes.data?.some(
                (storage) =>
                    storage.expandable &&
                    (volume.storageClass === undefined
                        ? storage.isDefault
                        : storage.name === volume.storageClass),
            ) ?? false
        );
    }

    let error = $state("");

    let resizing = $state<ManifestVolume | null>(null);

    let newSize = $state("");

    let dropping = $state<ManifestVolume | null>(null);

    const nextBytes = $derived(storageBytes(newSize));

    const shrinks = $derived(
        nextBytes !== null &&
            nextBytes < (storageBytes(resizing?.size ?? "") ?? 0),
    );

    const resizeReady = $derived(
        resizing !== null &&
            nextBytes !== null &&
            !shrinks &&
            newSize.trim() !== resizing.size &&
            !savingDraft,
    );

    let removing = $state<
        (ManifestMount & { volume: string }) | null
    >(null);

    let adding = $state(false);

    let target = $state("");

    let claim = $state("");

    let path = $state("");

    let size = $state("1Gi");

    const chosen = $derived(
        parsed.containers.find(
            (container) => containerKey(container) === target,
        ),
    );

    const claimName = $derived(claim.trim());

    // Also the pod volume's name, so a DNS label rather than a subdomain.
    const validClaim = $derived(
        /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/u.test(claimName),
    );

    // An existing claim is mounted as is; only a new one needs a size.
    const existing = $derived(
        parsed.volumes.some(
            (volume) => !volume.template && volume.name === claimName,
        ),
    );

    const validSize = $derived(
        /^\d+(\.\d+)?(Ki|Mi|Gi|Ti|Pi|Ei|k|M|G|T|P|E)?$/u.test(
            size.trim(),
        ),
    );

    const ready = $derived(
        chosen !== undefined &&
            validClaim &&
            path.trim().startsWith("/") &&
            (existing || validSize) &&
            !savingDraft,
    );

    async function save(edit: () => string) {
        error = "";

        try {
            error = (await saveDraft(edit())) ?? "";
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Unable to update the manifests.";
        }

        return !error;
    }

    function startAdding() {
        error = "";
        claim = "";
        path = "";
        size = "1Gi";
        target =
            parsed.containers.length === 1
                ? containerKey(parsed.containers[0]!)
                : "";
        adding = true;
    }
</script>

<div>
    <SettingsTitle text="Volumes" />
    {#if parsed.invalid}
        <Alert variant="error" class="mt-3">
            <AlertDescription>
                {parsed.invalid} Fix the manifests to edit their volumes.
            </AlertDescription>
        </Alert>
    {:else}
        <div class="mt-3 space-y-2">
            {#each parsed.volumes as volume (`${volume.template}/${volume.name}`)}
                <div class="rounded-md border px-4 py-3">
                    <div class="flex items-center gap-4">
                        <HardDrive
                            class="size-5 shrink-0 text-muted-foreground"
                            aria-hidden="true"
                        />
                        <div class="min-w-0 flex-1">
                            <p class="truncate">{volume.name}</p>
                            <p
                                class="mt-0.5 truncate text-xs text-muted-foreground"
                            >
                                {#if volume.owned}
                                    {volume.size || "No size"}
                                {:else}
                                    Defined outside these manifests
                                {/if}
                                {#if volume.template}
                                    · StatefulSet claim template
                                {/if}
                            </p>
                        </div>
                        <!-- Claim templates can't change once applied, and another resource's claim is edited there. -->
                        {#if !readOnly && volume.owned && !volume.template}
                            {#if expandable(volume)}
                                <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label="Resize {volume.name}"
                                    disabled={savingDraft}
                                    onclick={() => {
                                        error = "";
                                        newSize = volume.size;
                                        resizing = volume;
                                    }}
                                >
                                    <ArrowsOut
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                </Button>
                            {/if}
                            <Button
                                size="icon-xs"
                                variant="ghost"
                                aria-label="Remove {volume.name} from the manifests"
                                disabled={savingDraft}
                                onclick={() => {
                                    error = "";
                                    dropping = volume;
                                }}
                            >
                                <Trash2
                                    class="size-4"
                                    aria-hidden="true"
                                />
                            </Button>
                        {/if}
                    </div>
                    {#each volume.mounts as mount (`${mount.kind}/${mount.workload}/${mount.container}/${mount.path}`)}
                        <div
                            class="mt-2 flex items-center gap-2 pl-9 text-sm"
                        >
                            <span
                                class="min-w-0 flex-1 truncate font-mono"
                            >
                                {mount.path}
                            </span>
                            <span
                                class="truncate text-xs text-muted-foreground"
                            >
                                {mount.workload} · {mount.container}
                            </span>
                            {#if !readOnly && !volume.template}
                                <Button
                                    size="icon-xs"
                                    variant="ghost"
                                    aria-label="Unmount {volume.name} from {mount.path}"
                                    disabled={savingDraft}
                                    onclick={() => {
                                        error = "";
                                        removing = {
                                            ...mount,
                                            volume: volume.name,
                                        };
                                    }}
                                >
                                    <X
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                </Button>
                            {/if}
                        </div>
                    {/each}
                </div>
            {:else}
                <p
                    class="rounded-md border border-dashed px-4 py-3 text-sm text-muted-foreground"
                >
                    No volumes. Data written outside a volume is lost
                    when the pod restarts.
                </p>
            {/each}
        </div>
        {#if error && !removing && !adding && !resizing && !dropping}
            <Alert variant="error" class="mt-3">
                <AlertDescription>{error}</AlertDescription>
            </Alert>
        {/if}
        {#if !readOnly && volumesOff}
            <Alert variant="info" class="mt-3">
                <AlertDescription>
                    New volumes need a default StorageClass this
                    cluster doesn't offer.
                    <a
                        href={`/clusters/${cluster.id}`}
                        class="underline"
                    >
                        The cluster's page
                    </a>
                    says how to add one.
                </AlertDescription>
            </Alert>
        {:else if !readOnly && parsed.containers.length}
            <div class="mt-3">
                <Button
                    variant="outline"
                    disabled={savingDraft}
                    onclick={startAdding}
                >
                    <Plus class="size-4" aria-hidden="true" />
                    Volume
                </Button>
            </div>
        {/if}
    {/if}
</div>

{#if removing}
    {@const mount = removing}
    <ConfirmDialog
        bind:open={
            () => removing !== null,
            (open) => {
                if (!open) removing = null;
            }
        }
        title="Unmount {mount.volume}?"
        description="{mount.container} stops mounting it at {mount.path} on the next deploy. The volume and its data are kept."
        confirmLabel="Unmount"
        pending={savingDraft}
        {error}
        onconfirm={async () => {
            if (
                await save(() =>
                    removeManifestMount(
                        draft,
                        mount.kind,
                        mount.workload,
                        mount.container,
                        mount.path,
                    ),
                )
            )
                removing = null;
        }}
    />
{/if}

{#if dropping}
    {@const volume = dropping}
    <ConfirmDialog
        bind:open={
            () => dropping !== null,
            (open) => {
                if (!open) dropping = null;
            }
        }
        title="Remove {volume.name} from the manifests?"
        description="It is unmounted and leaves the manifests on the next deploy. The PersistentVolumeClaim and its data stay on the cluster as a volume card; deleting the card deletes them."
        confirmLabel="Remove"
        pending={savingDraft}
        {error}
        onconfirm={async () => {
            if (
                await save(() =>
                    removeManifestClaim(draft, volume.name),
                )
            )
                dropping = null;
        }}
    />
{/if}

<Dialog
    bind:open={
        () => resizing !== null,
        (open) => {
            if (!open && !savingDraft) resizing = null;
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>Resize {resizing?.name}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="manifest-volume-resize-form"
                class="space-y-4"
                onsubmit={async (event) => {
                    event.preventDefault();

                    const volume = resizing;

                    if (
                        resizeReady &&
                        volume &&
                        (await save(() =>
                            setClaimSize(
                                draft,
                                volume.name,
                                newSize.trim(),
                            ),
                        ))
                    )
                        resizing = null;
                }}
            >
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                <Field>
                    <Label for="manifest-volume-new-size" required>
                        Size
                    </Label>
                    <Input
                        id="manifest-volume-new-size"
                        bind:value={newSize}
                        placeholder="10Gi"
                        class="font-mono"
                        autocomplete="off"
                        spellcheck={false}
                        aria-invalid={shrinks}
                        aria-describedby="manifest-volume-new-size-hint"
                        disabled={savingDraft}
                    />
                    <FieldDescription
                        id="manifest-volume-new-size-hint"
                    >
                        {shrinks
                            ? "Volumes can only grow."
                            : "Grows on the next deploy. Volumes can't shrink."}
                    </FieldDescription>
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                onclick={() => (resizing = null)}
                disabled={savingDraft}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="manifest-volume-resize-form"
                loading={savingDraft}
                disabled={!resizeReady}
            >
                Resize
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>

<Dialog
    bind:open={
        () => adding,
        (open) => {
            if (!open && !savingDraft) adding = false;
        }
    }
>
    <DialogContent class="sm:max-w-md">
        <DialogHeader>
            <DialogTitle>New Volume</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="manifest-volume-form"
                class="space-y-4"
                onsubmit={async (event) => {
                    event.preventDefault();

                    if (
                        ready &&
                        chosen &&
                        (await save(() =>
                            addManifestVolume(
                                draft,
                                chosen.kind,
                                chosen.workload,
                                chosen.container,
                                claimName,
                                path.trim(),
                                size.trim(),
                            ),
                        ))
                    )
                        adding = false;
                }}
            >
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                <ManifestContainerField
                    id="manifest-volume-container"
                    containers={parsed.containers}
                    bind:value={target}
                    disabled={savingDraft}
                />
                <Field>
                    <Label for="manifest-volume-name" required>
                        Name
                    </Label>
                    <Input
                        id="manifest-volume-name"
                        bind:value={claim}
                        placeholder="data"
                        maxlength={63}
                        autocomplete="off"
                        spellcheck={false}
                        aria-invalid={Boolean(claimName) &&
                            !validClaim}
                        aria-describedby="manifest-volume-name-hint"
                        disabled={savingDraft}
                    />
                    <FieldDescription id="manifest-volume-name-hint">
                        {existing
                            ? "Mounts the existing claim."
                            : "Lowercase letters, digits and dashes. Names an existing claim to mount it again."}
                    </FieldDescription>
                </Field>
                <Field>
                    <Label for="manifest-volume-path" required>
                        Mount path
                    </Label>
                    <Input
                        id="manifest-volume-path"
                        bind:value={path}
                        placeholder="/data"
                        class="font-mono"
                        autocomplete="off"
                        spellcheck={false}
                        disabled={savingDraft}
                    />
                </Field>
                {#if !existing}
                    <Field>
                        <Label for="manifest-volume-size" required>
                            Size
                        </Label>
                        <Input
                            id="manifest-volume-size"
                            bind:value={size}
                            placeholder="1Gi"
                            class="font-mono"
                            autocomplete="off"
                            spellcheck={false}
                            aria-invalid={!validSize}
                            aria-describedby="manifest-volume-size-hint"
                            disabled={savingDraft}
                        />
                        <FieldDescription
                            id="manifest-volume-size-hint"
                        >
                            Uses the cluster's default storage class.
                        </FieldDescription>
                    </Field>
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                onclick={() => (adding = false)}
                disabled={savingDraft}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="manifest-volume-form"
                loading={savingDraft}
                disabled={!ready}
            >
                Add Volume
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
