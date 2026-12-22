<script lang="ts" module>
    export type ClusterSource = "server" | "connect" | "kubernetes";
</script>

<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import {
        RadioGroup,
        RadioPrimitive,
    } from "$lib/components/ui/radio-group";
    import ClusterIcon from "./cluster-icon.svelte";

    let {
        value = $bindable<ClusterSource>("server"),
        disabled = false,
    }: {
        value?: ClusterSource;
        disabled?: boolean;
    } = $props();

    const options: {
        value: ClusterSource;
        title: string;
        description: string;
        kind: "uncloud" | "kubernetes";
        badge?: string;
    }[] = [
        {
            value: "server",
            title: "New server",
            description: "Install Uncloud over SSH",
            kind: "uncloud",
        },
        {
            value: "connect",
            title: "Existing Uncloud",
            description: "Connect via sidecar URL",
            kind: "uncloud",
        },
        {
            value: "kubernetes",
            title: "Kubernetes",
            description: "Connect with kubectl",
            kind: "kubernetes",
            badge: "Experimental",
        },
    ];
</script>

<div class="@container">
    <RadioGroup
        bind:value
        {disabled}
        aria-label="Cluster setup method"
        class="grid grid-cols-1 gap-2 @[34rem]:grid-cols-3"
    >
        {#each options as option (option.value)}
            <RadioPrimitive.Root
                value={option.value}
                class="flex cursor-pointer items-center gap-3 rounded-xl border p-3 text-left outline-none transition-[border-color,background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-ring data-checked:border-foreground data-checked:bg-accent/60 data-checked:ring-1 data-checked:ring-foreground data-disabled:pointer-events-none data-disabled:opacity-64 not-data-checked:border-border not-data-checked:bg-background not-data-checked:hover:bg-accent/50"
            >
                <ClusterIcon
                    kind={option.kind}
                    distribution={null}
                    class="size-9 shrink-0"
                />
                <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                        <span
                            class="truncate text-sm font-semibold leading-5"
                        >
                            {option.title}
                        </span>
                        {#if option.badge}
                            <Badge variant="warning" size="sm">
                                {option.badge}
                            </Badge>
                        {/if}
                    </div>
                    <p
                        class="truncate text-xs leading-4 text-muted-foreground"
                    >
                        {option.description}
                    </p>
                </div>
            </RadioPrimitive.Root>
        {/each}
    </RadioGroup>
</div>
