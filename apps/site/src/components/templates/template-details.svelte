<script lang="ts">
    import {
        Frame,
        FrameHeader,
        FramePanel,
    } from "$lib/components/ui/frame";
    import type {
        PartVariables,
        TemplateCanvas,
    } from "@/lib/template-parts";
    import Canvas from "./template-canvas.svelte";

    interface TemplateFile {
        label: string;
        /** The part it belongs to, as an index. */
        part: number;
        content: string;
    }

    let {
        canvas,
        variables,
        files,
        note,
    }: {
        canvas: TemplateCanvas;
        /** One per part. */
        variables: PartVariables[];
        files: TemplateFile[];
        note?: string;
    } = $props();

    // Nothing is outlined on the canvas until you pick something.
    let picked = $state<number>();

    const selected = $derived(picked ?? 0);

    const file = $derived(files[selected]);

    const part = $derived(variables[file.part]);
</script>

<h2 class="text-3xl font-semibold tracking-tight">
    What lands on your canvas
</h2>
<div class="mt-6">
    <Canvas
        {canvas}
        selected={picked === undefined ? undefined : file.part}
        onselect={(index) =>
            (picked = files.findIndex((item) => item.part === index))}
    />
</div>

<div class="mt-16 grid items-start gap-3 lg:grid-cols-[1.35fr_1fr]">
    <section class="min-w-0">
        <Frame>
            <FrameHeader>
                <h2 class="text-lg font-semibold">Files you own</h2>
            </FrameHeader>
            {#if files.length > 1}
                <div
                    class="flex gap-6 overflow-x-auto px-5 text-[15px]"
                    role="group"
                    aria-label="File"
                >
                    {#each files as { label }, index (label)}
                        <button
                            type="button"
                            aria-pressed={index === selected}
                            onclick={() => (picked = index)}
                            class="shrink-0 rounded-t-sm border-b border-transparent pb-2.5 text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset aria-pressed:border-foreground aria-pressed:text-foreground"
                        >
                            {label}
                        </button>
                    {/each}
                </div>
            {/if}
            <FramePanel class="p-0">
                <!-- svelte-ignore a11y_no_noninteractive_tabindex (it scrolls, so the keyboard has to reach it) -->
                <pre
                    class="max-h-130 overflow-auto rounded-[inherit] p-5 font-mono text-[13px] leading-5.5 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none focus-visible:ring-inset"
                    tabindex="0"
                    role="region"
                    aria-label={file.label}><code>{#each file.content.split(/(\$\{[^}]+\})/) as text, index (index)}{#if index % 2}<span
                                    class="text-lit">{text}</span>{:else}{text}{/if}{/each}</code></pre>
            </FramePanel>
        </Frame>
        {#if note}
            <p class="mt-3 px-5 text-sm text-muted-foreground">
                {note}
            </p>
        {/if}
    </section>

    <div class="grid min-w-0 gap-3">
        {#if part.asked.length > 0}
            <Frame>
                <FrameHeader>
                    <h2 class="text-lg font-semibold">
                        Clowder asks you for
                    </h2>
                </FrameHeader>
                <FramePanel class="p-0">
                    <ul class="divide-y">
                        {#each part.asked as name (name)}
                            <li
                                class="px-5 py-2.5 font-mono text-[13px] wrap-anywhere"
                            >
                                {name}
                            </li>
                        {/each}
                    </ul>
                </FramePanel>
            </Frame>
        {/if}
        {#if part.filled.length > 0}
            <Frame>
                <FrameHeader>
                    <h2 class="text-lg font-semibold">
                        Filled in for you
                    </h2>
                </FrameHeader>
                <FramePanel class="p-0">
                    <dl class="divide-y text-sm">
                        {#each part.filled as { name, value, automatic } (name)}
                            <div
                                class="flex justify-between gap-6 px-5 py-2.5"
                            >
                                <dt
                                    class="min-w-0 font-mono text-[13px] wrap-anywhere"
                                >
                                    {name}
                                </dt>
                                <dd
                                    class={[
                                        "max-w-[55%] shrink-0 text-right wrap-anywhere",
                                        automatic
                                            ? "text-lit"
                                            : "text-muted-foreground",
                                    ]}
                                >
                                    {value}
                                </dd>
                            </div>
                        {/each}
                    </dl>
                </FramePanel>
            </Frame>
        {/if}
    </div>
</div>
