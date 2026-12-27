<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "sun" (https://lunicons.app) -->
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
    <circle cx="12" cy="12" r="3" />
    <path d="M19 12H21" />
    <path d="M16.91 16.91L18.36 18.36" />
    <path d="M12 19V21" />
    <path d="M7.09 16.91L5.64 18.36" />
    <path d="M5 12H3" />
    <path d="M7.09 7.09L5.64 5.64" />
    <path d="M12 5V3" />
    <path d="M16.91 7.09L18.36 5.64" />
</svg>
