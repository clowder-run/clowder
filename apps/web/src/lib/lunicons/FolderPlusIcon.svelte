<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "folder-plus" (https://lunicons.app) -->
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
        d="M6 4L8.59 4C8.85 4 9.1 4.11 9.29 4.29L10.71 5.71C10.9 5.89 11.15 6 11.41 6L18 6C19.66 6 21 7.34 21 9L21 13.54M13.13 20L6 20C4.34 20 3 18.66 3 17L3 7C3 5.34 4.34 4 6 4"
    />
    <path d="M3 10H21" />
    <path d="M19 17V21" />
    <path d="M17 19H21" />
</svg>
