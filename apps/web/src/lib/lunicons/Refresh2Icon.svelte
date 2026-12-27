<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "refresh-2" (https://lunicons.app) -->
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
    <path d="M3.51 9A9 9 0 0 1 20.49 9" />
    <path d="M20.49 15A9 9 0 0 1 3.51 15" />
    <path d="M14 9H20V3" />
    <path d="M10 15H4V21" />
</svg>
