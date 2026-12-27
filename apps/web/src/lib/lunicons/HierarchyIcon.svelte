<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "hierarchy" (https://lunicons.app) -->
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
    <rect x="3" y="9" width="5" height="6" rx="2" />
    <rect x="16" y="3" width="5" height="6" rx="2" />
    <rect x="16" y="15" width="5" height="6" rx="2" />
    <path d="M8 12H12" />
    <path d="M16 6H14A2 2 0 0 0 12 8V16A2 2 0 0 0 14 18H16" />
</svg>
