<script lang="ts">
    import { navigate } from "astro:transitions/client";
    import { staticClient } from "fumadocs-core/search/client/orama-static";
    import {
        Command,
        CommandCollection,
        CommandDialog,
        CommandDialogPopup,
        CommandEmpty,
        CommandInput,
        CommandItem,
        CommandList,
    } from "$lib/components/ui/command";
    import { excerpt } from "@/lib/search-excerpt";

    // The docs search, in the header of every page, which loads it when it's first opened.

    let { open = $bindable() }: { open: boolean } = $props();

    const client = staticClient();

    type Result = Awaited<ReturnType<typeof client.search>>[number];

    let query = $state("");

    let results = $state.raw<Result[]>([]);

    let status = $state<"idle" | "searching" | "done" | "failed">(
        "idle",
    );

    $effect(() => {
        const term = query.trim();

        let current = true;

        if (!term) {
            results = [];
            status = "idle";

            return;
        }

        status = "searching";

        const timer = window.setTimeout(() => {
            client.search(term).then(
                (found) => {
                    if (!current) return;

                    results = found;
                    status = "done";
                },
                () => {
                    if (!current) return;

                    results = [];
                    status = "failed";
                },
            );
        }, 150);

        return () => {
            current = false;
            window.clearTimeout(timer);
        };
    });

    function choose(result: Result) {
        open = false;
        query = "";
        void navigate(result.url);
    }
</script>

<CommandDialog bind:open>
    <CommandDialogPopup aria-label="Search the docs">
        <Command
            items={results}
            filter={null}
            bind:value={query}
            itemToStringValue={(result: Result) => result.content}
        >
            <CommandInput
                placeholder="Search"
                aria-label="Search the docs"
            />
            <CommandEmpty>
                {#if status === "failed"}
                    Search failed. Reload the page to try again.
                {:else if status === "done"}
                    No results found
                {:else if status === "searching"}
                    Searching...
                {/if}
            </CommandEmpty>
            <CommandList>
                <CommandCollection>
                    {#snippet children(result: Result)}
                        <CommandItem
                            value={result}
                            class={[
                                "flex-col items-start",
                                result.type !== "page" &&
                                    "ms-3 rounded-s-none border-s ps-4 text-muted-foreground",
                            ]}
                            onclick={() => choose(result)}
                        >
                            {#if result.breadcrumbs?.length}
                                <span
                                    class="text-xs text-muted-foreground"
                                >
                                    {result.breadcrumbs.join(" › ")}
                                </span>
                            {/if}
                            <span
                                class={[
                                    "max-w-full wrap-anywhere",
                                    result.type !== "text" &&
                                        "font-medium text-foreground",
                                ]}
                            >
                                {#each excerpt(result.content, query) as part, index (index)}
                                    <svelte:element
                                        this={part.code
                                            ? "code"
                                            : "span"}
                                        class={[
                                            part.code &&
                                                "font-mono text-[0.9em]",
                                            part.match &&
                                                "text-lit underline",
                                        ]}
                                    >
                                        {part.text}
                                    </svelte:element>
                                {/each}
                            </span>
                        </CommandItem>
                    {/snippet}
                </CommandCollection>
            </CommandList>
        </Command>
    </CommandDialogPopup>
</CommandDialog>
