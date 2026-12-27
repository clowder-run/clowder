<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "database" (https://lunicons.app) -->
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
    <path d="M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0Z" />
    <path d="M4 6V18a8 3 0 0 0 16 0V6" />
    <path d="M4 12a8 3 0 0 0 16 0" />
</svg>
