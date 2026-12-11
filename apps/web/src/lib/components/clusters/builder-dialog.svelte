<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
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
        NumberField,
        NumberFieldDecrement,
        NumberFieldGroup,
        NumberFieldIncrement,
        NumberFieldInput,
    } from "$lib/components/ui/number-field";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { createMutation } from "@tanstack/svelte-query";
    import { untrack } from "svelte";

    type Builder = {
        id: string;
        name: string;
        machine: string;
        runtime: string | null;
        cacheGb: number;
    };

    let {
        clusterId,
        machines,
        builder,
        onclose,
    }: {
        clusterId: string;
        machines: { id: string; name: string }[];
        /** The builder to edit; a new one is added without it. */
        builder?: Builder;
        onclose: () => void;
    } = $props();

    // The card mounts this per opening, so the fields start from what was saved then.
    const saved = untrack(() => builder);

    let name = $state(saved?.name ?? "Builder");

    let machine = $state(
        saved?.machine ?? untrack(() => machines[0]?.name ?? ""),
    );

    let runtime = $state(saved?.runtime ?? "");

    let cacheGb = $state(saved?.cacheGb ?? 10);

    async function onSuccess() {
        onclose();
        await queryClient.invalidateQueries({
            queryKey: orpc.cluster.listBuilders.key(),
        });
    }

    const createState = createMutation(() =>
        orpc.cluster.createBuilder.mutationOptions({ onSuccess }),
    );

    const updateState = createMutation(() =>
        orpc.cluster.updateBuilder.mutationOptions({ onSuccess }),
    );

    const pending = $derived(
        createState.isPending || updateState.isPending,
    );

    const error = $derived(createState.error ?? updateState.error);

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (pending) return;

        const settings = {
            clusterId,
            runtime: runtime.trim(),
            cacheGb,
        };

        if (builder)
            updateState.mutate({
                ...settings,
                builderId: builder.id,
            });
        else createState.mutate({ ...settings, name, machine });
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
                {builder ? `Edit ${builder.name}` : "Add builder"}
            </DialogTitle>
        </DialogHeader>
        <DialogPanel>
            <form
                id="builder-form"
                class="space-y-4"
                aria-busy={pending}
                onsubmit={submit}
            >
                {#if error}
                    <Alert variant="error" role="alert">
                        <AlertDescription>
                            {error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
                {#if !builder}
                    <Field>
                        <Label for="builder-name" required>
                            Name
                        </Label>
                        <Input
                            id="builder-name"
                            bind:value={name}
                            autocomplete="off"
                            maxlength={100}
                            required
                            disabled={pending}
                        />
                    </Field>
                    <Field>
                        <Label for="builder-machine" required>
                            Machine
                        </Label>
                        <Select
                            value={machine}
                            items={machines.map((item) => ({
                                value: item.name,
                                label: item.name,
                            }))}
                            disabled={pending}
                            onValueChange={(value) =>
                                (machine = value ?? machine)}
                        >
                            <SelectTrigger id="builder-machine">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each machines as item (item.id)}
                                    <SelectItem
                                        value={item.name}
                                        label={item.name}
                                    >
                                        {item.name}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                    </Field>
                {/if}
                <Field>
                    <Label for="builder-runtime">Runtime</Label>
                    <Input
                        id="builder-runtime"
                        bind:value={runtime}
                        class="font-mono"
                        placeholder="Docker default"
                        autocomplete="off"
                        spellcheck="false"
                        maxlength={128}
                        disabled={pending}
                    />
                    <FieldDescription>
                        Needs Uncloud newer than 0.22 and the runtime
                        on the machine, see
                        <a
                            class="underline underline-offset-2"
                            href="https://docs.docker.com/engine/daemon/alternative-runtimes/"
                            target="_blank"
                            rel="noreferrer"
                        >
                            alternative runtimes
                        </a>
                    </FieldDescription>
                </Field>
                <Field>
                    <Label for="builder-cache">
                        Cache limit (GB)
                    </Label>
                    <NumberField
                        id="builder-cache"
                        min={1}
                        max={1000}
                        disabled={pending}
                        bind:value={
                            () => cacheGb,
                            (value) => (cacheGb = value ?? cacheGb)
                        }
                    >
                        <NumberFieldGroup>
                            <NumberFieldDecrement />
                            <NumberFieldInput />
                            <NumberFieldIncrement />
                        </NumberFieldGroup>
                    </NumberField>
                </Field>
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                variant="outline"
                disabled={pending}
                onclick={onclose}
            >
                Cancel
            </Button>
            <Button
                type="submit"
                form="builder-form"
                loading={pending}
            >
                {builder ? "Save and redeploy" : "Add builder"}
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
