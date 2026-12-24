<script lang="ts">
    import type { NotificationChannelType } from "@clowder/db/schema/index";
    import { cn } from "$lib/utils";
    import WebhooksLogo from "phosphor-svelte/lib/WebhooksLogoIcon";

    let {
        type,
        class: className = "size-5",
    }: { type: NotificationChannelType; class?: string } = $props();

    // All from svgl.app but ntfy, which is from dashboard-icons.
    const icons = {
        discord: "/icons/discord.svg",
        slack: "/icons/slack.svg",
        telegram: "/icons/telegram.svg",
        ntfy: "/icons/ntfy.svg",
        gchat: "/icons/google-chat.svg",
    };
</script>

{#if type === "webhook"}
    <WebhooksLogo
        class={cn("shrink-0", className)}
        aria-hidden="true"
    />
{:else}
    <img
        src={icons[type]}
        alt=""
        aria-hidden="true"
        class={cn("shrink-0 object-contain", className)}
    />
{/if}
