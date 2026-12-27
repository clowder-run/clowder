<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "cpu" (https://lunicons.app) -->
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
    <rect x="5" y="5" width="14" height="14" rx="4" />
    <rect x="9" y="9" width="6" height="6" rx="2" />
    <path d="M10 3V5" />
    <path d="M10 19V21" />
    <path d="M3 10H5" />
    <path d="M19 10H21" />
    <path d="M14 3V5" />
    <path d="M14 19V21" />
    <path d="M3 14H5" />
    <path d="M19 14H21" />
</svg>
