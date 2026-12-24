<script lang="ts">
    import type { NotificationChannelType } from "@clowder/db/schema/index";
    import ProviderPicker from "$lib/components/shared/provider-picker.svelte";
    import { channelTypeIds, channelTypes } from "./channels";
    import ServiceIcon from "./service-icon.svelte";

    let {
        onpick,
        disabled,
    }: {
        onpick: (type: NotificationChannelType) => void;
        disabled?: boolean;
    } = $props();
</script>

<ProviderPicker
    class="grid-cols-3"
    options={channelTypeIds.map((id) => ({
        id,
        label: channelTypes[id].label,
    }))}
    {onpick}
    {disabled}
>
    {#snippet icon(type)}
        <ServiceIcon {type} class="size-6.5" />
    {/snippet}
</ProviderPicker>
