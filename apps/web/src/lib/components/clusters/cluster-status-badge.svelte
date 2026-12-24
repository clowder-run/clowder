<!-- What a cluster's own diagnostics say about it, beside its name. -->
<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import CircleAlert from "phosphor-svelte/lib/WarningCircleIcon";
    import CircleCheck from "phosphor-svelte/lib/CheckCircleIcon";

    let {
        status,
    }: {
        /** Undefined when the cluster didn't answer. */
        status: "healthy" | "degraded" | undefined;
    } = $props();
</script>

{#if status === "healthy"}
    <Badge variant="success">
        <CircleCheck aria-hidden="true" />
        Healthy
    </Badge>
{:else}
    <Badge variant={status ? "warning" : "error"}>
        <CircleAlert aria-hidden="true" />
        {status ? "Degraded" : "Unavailable"}
    </Badge>
{/if}
