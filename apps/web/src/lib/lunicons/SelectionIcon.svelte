<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "selection" (https://lunicons.app) -->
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
    <path d="M3 6V4.5A1.5 1.5 0 0 1 4.5 3H6" />
    <path d="M3 18V19.5A1.5 1.5 0 0 0 4.5 21H6" />
    <path d="M21 6V4.5A1.5 1.5 0 0 0 19.5 3H18" />
    <path d="M21 18V19.5A1.5 1.5 0 0 1 19.5 21H18" />
    <path d="M10 3H14" />
    <path d="M10 21H14" />
    <path d="M3 10V14" />
    <path d="M21 10V14" />
</svg>
