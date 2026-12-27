<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "layout-dashboard" (https://lunicons.app) -->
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
    <rect x="3" y="3" width="7" height="10" rx="2" />
    <rect x="3" y="17" width="7" height="4" rx="2" />
    <rect x="14" y="3" width="7" height="4" rx="2" />
    <rect x="14" y="11" width="7" height="10" rx="2" />
</svg>
