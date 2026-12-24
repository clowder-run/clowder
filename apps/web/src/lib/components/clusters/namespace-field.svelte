<!-- The namespace of a new environment: any, or one of those the cluster is limited to. -->
<script lang="ts">
    import { orpc } from "$lib/api/orpc";
    import { Field, FieldError } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { createQuery } from "@tanstack/svelte-query";
    import { watch } from "runed";

    let {
        clusterId,
        value = $bindable(),
        ready = $bindable(false),
        disabled = false,
    }: {
        clusterId: string;
        value: string;
        /** Whether the form can be sent: a limited cluster needs one of its namespaces. */
        ready?: boolean;
        disabled?: boolean;
    } = $props();

    const id = $props.id();

    const query = createQuery(() =>
        orpc.cluster.listNamespaces.queryOptions({
            input: { clusterId },
            // Another project may have taken one since the last time this was open.
            staleTime: 0,
        }),
    );

    const namespaces = $derived(query.data ?? []);

    const full = $derived(
        namespaces.length > 0 &&
            namespaces.every(({ usedBy }) => usedBy !== null),
    );

    // One picked or typed for another cluster doesn't carry over.
    watch(
        () => clusterId,
        () => {
            value = "";
        },
    );

    $effect(() => {
        ready =
            query.data !== undefined &&
            (namespaces.length === 0 || value !== "");
    });
</script>

<Field invalid={query.isError || full}>
    <Label for={id} required={namespaces.length > 0}>Namespace</Label>
    {#if query.isPending}
        <Skeleton loading label="Loading namespaces" class="w-full">
            <div class="h-8 w-full">Generated if left empty</div>
        </Skeleton>
    {:else if query.isError}
        <FieldError>
            Unable to load the cluster's namespaces: {query.error
                .message}
        </FieldError>
    {:else if namespaces.length > 0}
        <Select
            bind:value
            items={namespaces.map(({ name }) => ({
                label: name,
                value: name,
            }))}
            disabled={disabled || full}
        >
            <SelectTrigger {id}>
                <SelectValue placeholder="Select a namespace" />
            </SelectTrigger>
            <SelectContent>
                {#each namespaces as { name, usedBy } (name)}
                    <SelectItem
                        value={name}
                        label={name}
                        disabled={usedBy !== null}
                    >
                        {name}
                        {#if usedBy}
                            <span class="text-muted-foreground">
                                used by {usedBy}
                            </span>
                        {/if}
                    </SelectItem>
                {/each}
            </SelectContent>
        </Select>
        {#if full}
            <FieldError>
                Every namespace is in use. Add one on the <a
                    class="underline"
                    href="/clusters/{clusterId}?tab=settings&dialog=namespaces"
                >
                    cluster's page
                </a>
            </FieldError>
        {/if}
    {:else}
        <Input
            {id}
            bind:value
            maxlength={63}
            pattern="[a-z0-9]([\-a-z0-9]*[a-z0-9])?"
            title="Lowercase letters, digits and dashes"
            placeholder="Generated if left empty"
            {disabled}
        />
    {/if}
</Field>
