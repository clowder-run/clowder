<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "magic-wand" (https://lunicons.app) -->
<svg
    width="24"
    height="24"
    viewBox="0 0 24 24"
    aria-hidden="true"
    fill="none"
    stroke="currentColor"
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    {...props}
>
    <path d="M4 20L11 13" />
    <path d="M16 3Q17 7 21 8Q17 9 16 13Q15 9 11 8Q15 7 16 3Z" />
    <path d="M6 5V9" />
    <path d="M4 7H8" />
</svg>
