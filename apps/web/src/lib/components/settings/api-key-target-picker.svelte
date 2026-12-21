<script lang="ts">
    import {
        ComboboxChip,
        ComboboxChips,
        ComboboxChipsInput,
        ComboboxCollection,
        ComboboxEmpty,
        ComboboxItem,
        ComboboxList,
        ComboboxPopup,
        ComboboxPrimitive,
    } from "$lib/components/ui/combobox";
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import {
        ALL_PROJECTS,
        changeTargets,
        environmentTarget,
    } from "./api-key-targets";

    let {
        id,
        projects,
        value,
        onchange,
        disabled = false,
    }: {
        id: string;
        projects: Awaited<
            ReturnType<AppRouterClient["apiKeys"]["listTargets"]>
        >;
        value: string[];
        onchange: (targets: string[]) => void;
        disabled?: boolean;
    } = $props();

    // The popup anchors to the whole chips field, not the small input after the last chip.
    let chips = $state<HTMLElement | null>(null);

    type Option = {
        label: string;
        environment?: string;
        cluster?: string;
    };

    const options = $derived(
        new Map<string, Option>([
            [ALL_PROJECTS, { label: "All projects" }],
            ...projects.flatMap((project): [string, Option][] => [
                [
                    project.id,
                    {
                        label: project.name,
                        cluster: project.clusterName,
                    },
                ],
                ...project.environments.map(
                    (environment): [string, Option] => [
                        environmentTarget(project.id, environment.id),
                        {
                            label: `${project.name} / ${environment.name}`,
                            environment: environment.name,
                        },
                    ],
                ),
            ]),
        ]),
    );

    const labelOf = (target: string) =>
        options.get(target)?.label ?? "Deleted";
</script>

<ComboboxPrimitive.Root
    multiple
    items={[...options.keys()]}
    itemToStringLabel={labelOf}
    bind:value={
        () => value,
        (next) => onchange(changeTargets(value, next ?? []))
    }
    {disabled}
>
    <ComboboxChips bind:ref={chips}>
        {#each value as target (target)}
            <ComboboxChip
                aria-label={labelOf(target)}
                removeProps={{
                    "aria-label": `Remove ${labelOf(target)}`,
                }}
            >
                <span class="max-w-64 truncate">
                    {labelOf(target)}
                </span>
            </ComboboxChip>
        {/each}
        <ComboboxChipsInput
            {id}
            placeholder={value.length ? "" : "Choose projects"}
        />
    </ComboboxChips>
    <ComboboxPopup anchor={chips}>
        <ComboboxEmpty>No matches</ComboboxEmpty>
        <ComboboxList>
            <ComboboxCollection>
                {#snippet children(target: string)}
                    {@const option = options.get(target)}
                    <ComboboxItem
                        value={target}
                        aria-label={labelOf(target)}
                    >
                        <span
                            class="truncate {option?.environment
                                ? 'pl-4 text-muted-foreground'
                                : ''}"
                        >
                            {option?.environment ?? option?.label}
                        </span>
                        {#if option?.cluster}
                            <span
                                class="truncate text-xs text-muted-foreground"
                            >
                                {option.cluster}
                            </span>
                        {/if}
                    </ComboboxItem>
                {/snippet}
            </ComboboxCollection>
        </ComboboxList>
    </ComboboxPopup>
</ComboboxPrimitive.Root>
