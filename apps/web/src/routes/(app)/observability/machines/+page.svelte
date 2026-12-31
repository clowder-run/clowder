<script lang="ts">
    // Loaded with the page, which would otherwise fetch it only once it runs.
    import "$lib/components/observability/machines-view.svelte";
    import ObservabilityView from "$lib/components/observability/observability-view.svelte";
</script>

<ObservabilityView view="machines" />
