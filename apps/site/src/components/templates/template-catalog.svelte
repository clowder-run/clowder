<script lang="ts">
    import Search from "$lib/lunicons/SearchIcon.svelte";
    import { Input } from "$lib/components/ui/input";
    import type { TemplateCard } from "@/lib/templates";
    import TemplateRow from "./template-row.svelte";

    interface Shelf {
        id: string;
        name: string;
        templates: TemplateCard[];
    }

    let { shelves }: { shelves: Shelf[] } = $props();

    let query = $state("");

    const matching = $derived.by(() => {
        const term = query.trim().toLowerCase();

        return shelves.flatMap((shelf) => {
            const templates = shelf.templates.filter((template) =>
                `${template.name} ${template.description} ${template.keywords}`
                    .toLowerCase()
                    .includes(term),
            );

            return templates.length > 0
                ? [{ ...shelf, templates }]
                : [];
        });
    });

    const count = $derived(
        matching.reduce(
            (total, shelf) => total + shelf.templates.length,
            0,
        ),
    );
</script>

<div
    class="mt-12 grid items-start gap-x-16 gap-y-10 md:mt-20 md:grid-cols-[12.5rem_minmax(0,1fr)]"
>
    <div class="min-w-0 md:sticky md:top-24">
        <div class="relative">
            <Search
                class="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                aria-hidden="true"
            />
            <Input
                type="search"
                size="lg"
                bind:value={query}
                placeholder="Search"
                aria-label="Search templates"
                class="[&_input]:pl-9"
            />
        </div>
        <p class="sr-only" aria-live="polite">
            {count}
            {count === 1 ? "template" : "templates"}
        </p>
        <nav
            aria-label="Categories"
            class="no-scrollbar mt-3 flex gap-5 overflow-x-auto md:flex-col md:gap-0"
        >
            {#each matching as shelf (shelf.id)}
                <a
                    href="#{shelf.id}"
                    class="flex shrink-0 justify-between gap-1.5 rounded-sm py-1.5 text-[15px] text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                >
                    {shelf.name}
                    <span class="tabular-nums">
                        {shelf.templates.length}
                    </span>
                </a>
            {/each}
        </nav>
    </div>

    <div class="grid gap-14">
        {#each matching as shelf (shelf.id)}
            <section id={shelf.id} class="scroll-mt-24">
                <h2
                    class="border-b pb-3 text-2xl font-semibold tracking-tight"
                >
                    {shelf.name}
                </h2>
                <ul class="grid gap-x-10 lg:grid-cols-2">
                    {#each shelf.templates as template (template.slug)}
                        <li>
                            <TemplateRow {template} />
                        </li>
                    {/each}
                </ul>
            </section>
        {:else}
            <p class="text-muted-foreground">
                No template matches “{query.trim()}”. You can still
                deploy any Docker image or Compose file.
            </p>
        {/each}
    </div>
</div>
