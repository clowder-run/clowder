<!-- A machine's OS as its logo. The name is always written beside it, so it's decorative. -->
<script lang="ts">
    import { cn } from "$lib/utils";
    import HardDrives from "phosphor-svelte/lib/HardDrivesIcon";
    import LinuxLogo from "phosphor-svelte/lib/LinuxLogoIcon";
    import { osLogo } from "./os";

    let {
        os,
        class: className,
    }: {
        /** Null until the machine reported it. */
        os: string | null;
        class?: string;
    } = $props();

    const src = $derived(os ? osLogo(os) : null);
</script>

{#if src}
    <img
        {src}
        alt=""
        class={cn("size-5 shrink-0 object-contain", className)}
    />
{:else}
    {@const Icon = os ? LinuxLogo : HardDrives}
    <Icon
        class={cn("size-5 shrink-0 text-muted-foreground", className)}
        aria-hidden="true"
    />
{/if}
