<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "inbox" (https://lunicons.app) -->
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
    <path
        d="M3 13H6.46A1 1 0 0 1 7.3 13.45L8.7 15.55A1 1 0 0 0 9.54 16H14.46A1 1 0 0 0 15.3 15.55L16.7 13.45A1 1 0 0 1 17.54 13H21"
    />
</svg>
