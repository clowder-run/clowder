<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import * as v from "valibot";
    import SettingsTitle from "./settings-title.svelte";

    let {
        clusterId,
        projectId,
        resourceId,
        settings,
        readOnly,
    }: {
        clusterId: string;
        projectId: string;
        resourceId: string;
        /** The resource's settings as saved. */
        settings: unknown;
        readOnly: boolean;
    } = $props();

    const DEFAULT = "default";

    const settingsSchema = v.fallback(
        v.object({ builderId: v.optional(v.string()) }),
        {},
    );

    const buildersQuery = createQuery(() =>
        orpc.cluster.listBuilders.queryOptions({
            input: { clusterId },
        }),
    );

    const builders = $derived(buildersQuery.data ?? []);

    const items = $derived([
        {
            value: DEFAULT,
            label: builders[0]
                ? `Cluster default (${builders[0].name})`
                : "Cluster default",
        },
        ...builders.map(({ id, name, machine }) => ({
            value: id,
            label: `${name} on ${machine}`,
        })),
    ]);

    // A removed builder leaves its id behind, which means the default again.
    const value = $derived.by(() => {
        const { builderId } = v.parse(settingsSchema, settings);

        return builders.some(({ id }) => id === builderId) &&
            builderId
            ? builderId
            : DEFAULT;
    });

    const updateState = createMutation(() =>
        orpc.resources.setBuilder.mutationOptions({
            onSuccess: (resource) => {
                queryClient.setQueryData(
                    orpc.resources.getResource.queryKey({
                        input: { projectId, resourceId },
                    }),
                    resource,
                );
            },
        }),
    );
</script>

<div>
    <div class="flex items-center justify-between gap-4">
        <SettingsTitle text="Build Server" />
        {#if buildersQuery.isSuccess && builders.length === 0}
            <a
                class="text-sm underline underline-offset-2"
                href={`/clusters/${clusterId}?tab=settings&dialog=add-builder`}
            >
                Add a builder
            </a>
        {:else}
            <Select
                {value}
                {items}
                disabled={readOnly ||
                    updateState.isPending ||
                    !buildersQuery.isSuccess}
                onValueChange={(next) =>
                    updateState.mutate({
                        projectId,
                        resourceId,
                        builderId:
                            !next || next === DEFAULT ? null : next,
                    })}
            >
                <SelectTrigger
                    class="max-w-72"
                    aria-label="Build server"
                >
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {#each items as item (item.value)}
                        <SelectItem
                            value={item.value}
                            label={item.label}
                        >
                            {item.label}
                        </SelectItem>
                    {/each}
                </SelectContent>
            </Select>
        {/if}
    </div>
    {#if buildersQuery.isError || updateState.isError}
        <Alert variant="error" class="mt-3">
            <AlertDescription>
                {(buildersQuery.error ?? updateState.error)?.message}
            </AlertDescription>
        </Alert>
    {/if}
</div>
