<script lang="ts">
    import AppProviders from "$lib/components/app-providers.svelte";

    const { children } = $props();
</script>

<AppProviders>
    {@render children()}
</AppProviders>
