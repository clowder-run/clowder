<!-- What a notification is about, with its state as a dot. -->
<script lang="ts">
    import type { AppNotification } from "$lib/notifications";
    import Bucket from "$lib/lunicons/BucketIcon.svelte";
    import Box from "$lib/lunicons/CubeIcon.svelte";
    import Server from "$lib/lunicons/ServerIcon.svelte";

    let {
        icon,
        subject,
        state,
    }: Pick<AppNotification, "icon" | "subject"> & {
        state: AppNotification["severity"] | "resolved";
    } = $props();

    const icons = { cluster: Server, resource: Box, bucket: Bucket };

    const Icon = $derived(icons[subject]);

    const dots = {
        error: "bg-destructive",
        warning: "bg-warning",
        resolved: "bg-success",
    };

    const labels = {
        error: "Error",
        warning: "Warning",
        resolved: "Resolved",
    };
</script>

<span
    class="relative flex size-8 shrink-0 items-center justify-center rounded-lg border bg-muted"
>
    {#if icon}
        <img src={icon} alt="" class="size-4 object-contain" />
    {:else}
        <Icon class="size-4" aria-hidden="true" />
    {/if}
    <span
        class={[
            "absolute -end-0.5 -bottom-0.5 size-2.5 rounded-full border-2 border-popover",
            dots[state],
        ]}
        role="img"
        aria-label={labels[state]}
    ></span>
</span>
