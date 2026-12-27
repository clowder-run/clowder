<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "list" (https://lunicons.app) -->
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
    <path d="M4 6h0" />
    <path d="M4 12h0" />
    <path d="M4 18h0" />
    <path d="M8 6H20" />
    <path d="M8 12H20" />
    <path d="M8 18H16" />
</svg>
