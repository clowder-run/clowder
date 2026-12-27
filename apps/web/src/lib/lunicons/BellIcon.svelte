<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "bell" (https://lunicons.app) -->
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
    <path d="M12 3V5" />
    <path
        d="M6 11a6 6 0 0 1 12 0v3c0 1.2.7 2.2 2 3H4c1.3-.8 2-1.8 2-3Z"
    />
    <path d="M10 21H14" />
</svg>
