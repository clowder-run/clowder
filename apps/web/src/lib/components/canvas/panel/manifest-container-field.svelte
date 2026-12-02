<!-- Picks a container in the manifests; hidden when there is only one. -->
<script lang="ts">
    import { Field } from "$lib/components/ui/field";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import {
        containerKey,
        type ManifestContainer,
    } from "./manifest-edits";

    let {
        id,
        containers,
        value = $bindable(),
        disabled,
    }: {
        id: string;
        containers: ManifestContainer[];
        /** The chosen container's `containerKey`. */
        value: string;
        disabled: boolean;
    } = $props();

    const items = $derived(
        containers.map((container) => ({
            label: `${container.workload} · ${container.container}`,
            value: containerKey(container),
        })),
    );
</script>

{#if containers.length > 1}
    <Field>
        <Label for={id} required>Container</Label>
        <Select bind:value {items} {disabled} required>
            <SelectTrigger {id} aria-label="Container">
                <SelectValue placeholder="Select a container" />
            </SelectTrigger>
            <SelectContent>
                {#each items as item (item.value)}
                    <SelectItem value={item.value} label={item.label}>
                        {item.label}
                    </SelectItem>
                {/each}
            </SelectContent>
        </Select>
    </Field>
{/if}
