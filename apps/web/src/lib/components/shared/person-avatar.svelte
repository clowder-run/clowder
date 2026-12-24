<script lang="ts">
    import {
        Avatar,
        AvatarFallback,
        AvatarImage,
    } from "$lib/components/ui/avatar";
    import DitherAvatar from "./dither-avatar.svelte";

    let {
        name,
        image,
        class: className,
    }: {
        name: string;
        image?: string | null;
        class?: string;
    } = $props();
</script>

<Avatar class={className}>
    {#if image}<AvatarImage src={image} alt="" />{/if}
    <AvatarFallback class="overflow-hidden rounded-[inherit]">
        <DitherAvatar {name} />
    </AvatarFallback>
</Avatar>
