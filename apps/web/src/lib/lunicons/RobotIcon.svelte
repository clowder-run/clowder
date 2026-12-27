<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "robot" (https://lunicons.app) -->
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
    <rect x="5" y="7" width="14" height="14" rx="4" />
    <circle cx="12" cy="4" r="1" />
    <path d="M12 4V7" />
    <path d="M3 12V16" />
    <path d="M21 12V16" />
    <path d="M9 12h0" />
    <path d="M15 12h0" />
    <path d="M10 16H14" />
</svg>
