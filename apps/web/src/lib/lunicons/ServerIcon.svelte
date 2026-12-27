<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "server" (https://lunicons.app) -->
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
    <rect x="3" y="4" width="18" height="16" rx="4" />
    <path d="M3 12H21" />
    <path d="M7 8h0" />
    <path d="M7 16h0" />
    <path d="M11 8H17" />
    <path d="M11 16H17" />
</svg>
