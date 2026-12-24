<script lang="ts">
    import ProviderPicker from "$lib/components/shared/provider-picker.svelte";
    import {
        S3_PROVIDER_IDS,
        s3Providers,
        type S3ProviderId,
    } from "@clowder/s3/providers";
    import ProviderIcon from "./provider-icon.svelte";

    let {
        onpick,
        disabled,
    }: {
        onpick: (provider: S3ProviderId) => void;
        disabled?: boolean;
    } = $props();
</script>

<ProviderPicker
    class="grid-cols-2 sm:grid-cols-4"
    options={S3_PROVIDER_IDS.map((id) => ({
        id,
        label: s3Providers[id].name,
    }))}
    {onpick}
    {disabled}
>
    {#snippet icon(provider)}
        <ProviderIcon {provider} class="size-6.5" />
    {/snippet}
</ProviderPicker>
