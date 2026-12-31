<script lang="ts">
    import { ToastProvider } from "$lib/components/ui/toast";
    import { smart } from "skullet";
    import { SkulletProvider } from "skullet/svelte";
    import type { Snippet } from "svelte";

    // Not in the root layout: the login pages show neither toasts nor skeletons.
    let { children }: { children: Snippet } = $props();
</script>

<ToastProvider>
    <!-- Sends skullet's server-render measuring script once a page instead of per skeleton.
         No hold, so a skeleton shows the moment its query starts. -->
    <SkulletProvider reveal={{ ...smart, hold: 0 }}>
        {@render children()}
    </SkulletProvider>
</ToastProvider>
