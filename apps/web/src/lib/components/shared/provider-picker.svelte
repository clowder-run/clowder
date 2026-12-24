<!-- What can be connected, by logo. Picking one is the first step of adding it. -->
<script lang="ts" generics="Id extends string">
    import type { Snippet } from "svelte";

    let {
        options,
        icon,
        onpick,
        disabled = false,
        class: className,
    }: {
        options: readonly { id: Id; label: string }[];
        icon: Snippet<[Id]>;
        onpick: (id: Id) => void;
        disabled?: boolean;
        /** Its columns. */
        class: string;
    } = $props();
</script>

<ul class={["grid gap-2", className]}>
    {#each options as { id, label } (id)}
        <li>
            <button
                type="button"
                class="flex h-22 w-full cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border bg-background px-1 text-center text-[13px] leading-4 font-medium transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-64"
                {disabled}
                onclick={() => onpick(id)}
            >
                {@render icon(id)}
                {label}
            </button>
        </li>
    {/each}
</ul>
