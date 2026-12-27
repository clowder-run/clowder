<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "grid-dots" (https://lunicons.app) -->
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
    <circle cx="5" cy="5" r="1" />
    <circle cx="5" cy="12" r="1" />
    <circle cx="5" cy="19" r="1" />
    <circle cx="12" cy="5" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="12" cy="19" r="1" />
    <circle cx="19" cy="5" r="1" />
    <circle cx="19" cy="12" r="1" />
    <circle cx="19" cy="19" r="1" />
</svg>
