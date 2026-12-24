<script lang="ts">
    import ProviderPicker from "$lib/components/shared/provider-picker.svelte";
    import {
        gitProviderLabels,
        gitProviders,
        type GitProvider,
    } from "$lib/params/git-query-params";
    import ProviderIcon from "./provider-icon.svelte";

    let {
        onpick,
        disabled,
    }: {
        onpick: (provider: GitProvider) => void;
        disabled?: boolean;
    } = $props();
</script>

<ProviderPicker
    class="grid-cols-3 sm:grid-cols-5"
    options={gitProviders.map((id) => ({
        id,
        label: gitProviderLabels[id],
    }))}
    {onpick}
    {disabled}
>
    {#snippet icon(provider)}
        <ProviderIcon {provider} class="size-6.5" />
    {/snippet}
</ProviderPicker>
