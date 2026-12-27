<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "bell-ring" (https://lunicons.app) -->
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
    <path d="M12 4V6" />
    <path
        d="M7 11a5 5 0 0 1 10 0v3c0 1.2.7 2.2 2 3H5c1.3-.8 2-1.8 2-3Z"
    />
    <path d="M10 21H14" />
    <path d="M3.98 6.91A9 9 0 0 1 7.5 3.21" />
    <path d="M16.5 3.21A9 9 0 0 1 20.02 6.91" />
</svg>
