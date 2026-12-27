<script lang="ts">
    import { Badge } from "$lib/components/ui/badge";
    import type { TemplateCard } from "@/lib/templates";

    let { template }: { template: TemplateCard } = $props();
</script>

<a
    href="/templates/{template.slug}"
    class="group flex h-full items-start gap-4 rounded-lg py-4.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
>
    <img
        src={template.logoUrl}
        alt=""
        width="40"
        height="40"
        loading="lazy"
        decoding="async"
        class="size-10 shrink-0 object-contain"
    />
    <div class="min-w-0 flex-1">
        <h3
            class="text-[17px] leading-snug font-semibold underline-offset-4 group-hover:underline"
        >
            {template.name}
            {#if template.upcoming}
                <Badge
                    variant="secondary"
                    class="ms-1.5 align-middle"
                >
                    Next release
                </Badge>
            {/if}
        </h3>
        <p
            class="mt-0.5 text-sm leading-5.25 text-pretty text-muted-foreground"
        >
            {template.description}
        </p>
    </div>
    {#if template.companions.length > 0}
        <div
            class="flex shrink-0 items-center gap-1.5 pt-0.5 text-[13px] text-muted-foreground"
        >
            <span class="sr-only">Comes with</span>
            <span aria-hidden="true">+</span>
            {#each template.companions as companion (companion.name)}
                <img
                    src={companion.logoUrl}
                    alt={companion.name}
                    title={companion.name}
                    width="18"
                    height="18"
                    loading="lazy"
                    decoding="async"
                    class="size-4.5 object-contain"
                />
            {/each}
        </div>
    {/if}
</a>
