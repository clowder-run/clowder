<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "group" (https://lunicons.app) -->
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
    <path d="M3 7V5A2 2 0 0 1 5 3H7" />
    <path d="M17 3H19A2 2 0 0 1 21 5V7" />
    <path d="M21 17V19A2 2 0 0 1 19 21H17" />
    <path d="M7 21H5A2 2 0 0 1 3 19V17" />
    <rect x="7" y="7" width="4" height="4" rx="1" />
    <circle cx="15" cy="15" r="2" />
</svg>
