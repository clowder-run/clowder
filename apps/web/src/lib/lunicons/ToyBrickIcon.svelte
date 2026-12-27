<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "toy-brick" (https://lunicons.app) -->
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
    <path
        d="M3 19.5L3 12.41C3 12.15 3.11 11.9 3.29 11.71L5.13 9.87M18.83 8L19.5 8C20.33 8 21 8.67 21 9.5L21 16.52C21 16.82 20.86 17.11 20.62 17.3L16.27 20.78C16.09 20.92 15.88 21 15.65 21L4.5 21C3.67 21 3 20.33 3 19.5"
    />
    <path d="M3 12H16" />
    <path d="" />
    <path d="M16 12V21" />
    <rect x="5" y="4" width="4" height="4" rx="1" />
    <rect x="13" y="4" width="4" height="4" rx="1" />
</svg>
