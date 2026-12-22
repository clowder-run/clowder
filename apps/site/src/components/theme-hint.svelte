<script lang="ts">
    import Close from "phosphor-svelte/lib/XIcon";
    import { fade } from "svelte/transition";

    // A pixel cat pointing at the theme button. It goes through the accents, naming the one it turns into next.
    let {
        accents,
        ondismiss,
    }: {
        accents: { value: string; color: string }[];
        ondismiss: () => void;
    } = $props();

    let step = $state(0);

    const current = $derived(accents[step % accents.length]);

    const next = $derived(accents[(step + 1) % accents.length]);

    $effect(() => {
        if (matchMedia("(prefers-reduced-motion: reduce)").matches)
            return;

        const timer = setInterval(() => (step += 1), 1800);

        return () => clearInterval(timer);
    });
</script>

<div
    class="hint absolute top-full right-0 mt-4 text-sm font-semibold whitespace-nowrap"
    style:--coat={current.color}
    style:color={current.value === "violet" ? "white" : "#161616"}
    transition:fade={{ duration: 120 }}
>
    <svg class="cat" viewBox="0 0 7 8" aria-hidden="true">
        <path d="M0 0h1v1h1v1h3V1h1V0h1v8H0z" />
        <path class="eyes" d="M1 3h1v1H1zM5 3h1v1H5z" />
    </svg>
    <svg class="tail" viewBox="0 0 3 4" aria-hidden="true">
        <path d="M0 0h1v2h1v1h1v1H1V3H0z" />
    </svg>
    <span class="arrow" aria-hidden="true"></span>
    <div class="bubble flex items-center gap-2 py-2 ps-3.5 pe-2">
        <span class="sr-only">More themes here</span>
        <span class="flex gap-1" aria-hidden="true">
            I also come in
            <!-- Every name is laid out, so the bubble stays as wide as the longest. -->
            <span class="grid">
                {#each accents as accent (accent.value)}
                    <span
                        class={[
                            "col-start-1 row-start-1",
                            accent !== next && "invisible",
                        ]}
                    >
                        {accent.value}
                    </span>
                {/each}
            </span>
        </span>
        <button
            type="button"
            aria-label="Dismiss"
            class="grid size-6 cursor-pointer place-items-center opacity-70 outline-current hover:opacity-100 focus-visible:outline-2 focus-visible:-outline-offset-2"
            onclick={ondismiss}
        >
            <Close
                weight="bold"
                class="size-3.5"
                aria-hidden="true"
            />
        </button>
    </div>
</div>

<style>
    /* Drawn in 4px squares. */
    .bubble,
    .arrow {
        background: var(--coat);
    }
    .cat,
    .tail {
        position: absolute;
        fill: var(--coat);
        shape-rendering: crispEdges;
        pointer-events: none;
    }
    .hint,
    .bubble,
    .arrow,
    .cat,
    .tail {
        transition:
            background-color 180ms,
            fill 180ms,
            color 180ms;
    }
    .bubble {
        clip-path: polygon(
            0 8px,
            4px 8px,
            4px 4px,
            8px 4px,
            8px 0,
            calc(100% - 8px) 0,
            calc(100% - 8px) 4px,
            calc(100% - 4px) 4px,
            calc(100% - 4px) 8px,
            100% 8px,
            100% calc(100% - 8px),
            calc(100% - 4px) calc(100% - 8px),
            calc(100% - 4px) calc(100% - 4px),
            calc(100% - 8px) calc(100% - 4px),
            calc(100% - 8px) 100%,
            8px 100%,
            8px calc(100% - 4px),
            4px calc(100% - 4px),
            4px calc(100% - 8px),
            0 calc(100% - 8px)
        );
    }
    .arrow {
        position: absolute;
        top: -12px;
        right: 20px;
        width: 20px;
        height: 12px;
        clip-path: polygon(
            8px 0,
            12px 0,
            12px 4px,
            16px 4px,
            16px 8px,
            20px 8px,
            20px 12px,
            0 12px,
            0 8px,
            4px 8px,
            4px 4px,
            8px 4px
        );
    }
    .cat {
        top: -28px;
        left: 16px;
        width: 28px;
        height: 32px;
    }
    .eyes {
        fill: var(--background);
        animation: blink 3.2s steps(1) infinite;
    }
    .tail {
        top: 8px;
        left: -12px;
        width: 12px;
        height: 16px;
        animation: wag 1.2s steps(1) infinite;
    }
    @keyframes blink {
        93% {
            opacity: 0;
        }
    }
    @keyframes wag {
        50% {
            transform: translateY(-4px);
        }
    }
    @media (prefers-reduced-motion: reduce) {
        .eyes,
        .tail {
            animation: none;
        }
    }
</style>
