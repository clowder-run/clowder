<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "fire" (https://lunicons.app) -->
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
        d="M12 21a7 7 0 0 1-7-7c0-3 2-5.5 4-7.5.3 2 1.3 3 2.5 3.5C11.5 6 12.5 4 14 3c.5 3 5 5.5 5 11a7 7 0 0 1-7 7Z"
    />
    <path
        d="M12 17a3 3 0 0 1-3-3c0-1.5 1.5-3 3-4 1.5 1 3 2.5 3 4A3 3 0 0 1 12 17Z"
    />
</svg>
