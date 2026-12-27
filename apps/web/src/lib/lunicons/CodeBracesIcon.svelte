<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "code-braces" (https://lunicons.app) -->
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
        d="M8 4H7a2 2 0 0 0-2 2V9a3 3 0 0 1-2 3a3 3 0 0 1 2 3V18a2 2 0 0 0 2 2H8"
    />
    <path
        d="M16 4H17a2 2 0 0 1 2 2V9a3 3 0 0 0 2 3a3 3 0 0 0-2 3V18a2 2 0 0 1-2 2H16"
    />
    <path d="M10 12h0" />
    <path d="M14 12h0" />
</svg>
