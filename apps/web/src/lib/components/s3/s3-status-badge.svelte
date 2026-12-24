<!-- What the last test of an S3 connection found. Clowder tests each one every hour. -->
<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";

    let {
        status,
    }: {
        /** Null until the first test, and again once the connection changes. */
        status: "success" | "failure" | null;
    } = $props();
</script>

{#if status === "success"}
    <Badge variant="success">Works</Badge>
{:else if status === "failure"}
    <Badge variant="error">Test failed</Badge>
{:else}
    <Badge variant="secondary">Not tested</Badge>
{/if}
