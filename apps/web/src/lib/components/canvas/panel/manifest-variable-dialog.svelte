<!-- Adds an env entry to a container in the manifests. -->
<script lang="ts">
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
    import ReferenceInput from "$lib/components/variables/reference-input.svelte";
    import type { ReferenceTarget } from "$lib/components/variables/reference-options";
    import ManifestContainerField from "./manifest-container-field.svelte";
    import {
        containerKey,
        type ManifestContainer,
    } from "./manifest-edits";

    let {
        containers,
        targets,
        projectId,
        loading,
        taken,
        pending,
        error,
        onsubmit,
        onclose,
    }: {
        containers: ManifestContainer[];
        /** Resources whose variables the value may reference. */
        targets: ReferenceTarget[];
        projectId: string;
        loading: boolean;
        /** Whether the container already sets `key`. */
        taken: (target: ManifestContainer, key: string) => boolean;
        pending: boolean;
        error: string;
        onsubmit: (
            target: ManifestContainer,
            key: string,
            value: string,
        ) => void;
        onclose: () => void;
    } = $props();

    // A lone container needs no choosing.
    // svelte-ignore state_referenced_locally
    let target = $state(
        containers.length === 1 ? containerKey(containers[0]!) : "",
    );

    let key = $state("");

    let value = $state("");

    const chosen = $derived(
        containers.find(
            (container) => containerKey(container) === target,
        ),
    );

    const name = $derived(key.trim());

    // What Kubernetes accepts as an env name, minus the rarely used symbols.
    const validKey = $derived(/^[A-Za-z_][\w.-]*$/u.test(name));

    const keyTaken = $derived(
        chosen !== undefined && taken(chosen, name),
    );

    const ready = $derived(
        chosen !== undefined && validKey && !keyTaken && !pending,
    );

    function submit() {
        if (ready && chosen) onsubmit(chosen, name, value);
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
            <DialogTitle>New Variable</DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="manifest-variable-form"
                class="space-y-4"
                onsubmit={(event) => {
                    event.preventDefault();
                    submit();
                }}
            >
                {#if error}
                    <Alert variant="error">
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                {/if}
                <ManifestContainerField
                    id="manifest-variable-container"
                    {containers}
                    bind:value={target}
                    disabled={pending}
                />
                <Field>
                    <Label for="manifest-variable-key" required>
                        Name
                    </Label>
                    <Input
                        id="manifest-variable-key"
                        bind:value={key}
                        placeholder="VARIABLE_NAME"
                        class="font-mono"
                        autocomplete="off"
                        spellcheck={false}
                        aria-invalid={Boolean(name) &&
                            (!validKey || keyTaken)}
                        disabled={pending}
                    />
                    {#if name && !validKey}
                        <p
                            class="text-xs text-destructive-foreground"
                        >
                            Start with a letter or underscore; use
                            letters, digits, _, . or -.
                        </p>
                    {:else if keyTaken}
                        <p
                            class="text-xs text-destructive-foreground"
                        >
                            {name} already exists. Edit it from its row
                            instead.
                        </p>
                    {/if}
                </Field>
                <Field>
                    <Label>Value</Label>
                    <ReferenceInput
                        bind:value
                        label="Value"
                        {targets}
                        {projectId}
                        {loading}
                        onsubmit={submit}
                        onescape={() => {
                            if (!pending) onclose();
                        }}
                    />
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                onclick={onclose}
                disabled={pending}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="manifest-variable-form"
                loading={pending}
                disabled={!ready}
            >
                Add
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
