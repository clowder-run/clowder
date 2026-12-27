<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "copy" (https://lunicons.app) -->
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
    <path
        d="M4 12.24A3 3 0 0 1 3 10V6a3 3 0 0 1 3-3h4a3 3 0 0 1 2.24 1"
    />
    <rect x="8" y="8" width="12" height="12" rx="3" />
</svg>
