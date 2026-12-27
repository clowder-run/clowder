<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "lightbulb" (https://lunicons.app) -->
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
    <path d="M8 17V15.74A7 7 0 1 1 16 15.74V17Z" />
    <path d="M8 17v1a3 3 0 0 0 3 3h2a3 3 0 0 0 3-3v-1" />
    <path d="M9.1 9.22A3 3 0 0 1 11.22 7.1" />
</svg>
