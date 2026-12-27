<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "heart-pulse" (https://lunicons.app) -->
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
        d="M12 5.67A4.5 4.5 0 1 0 5 11.33L10.62 18.29Q12 20 13.38 18.29L19 11.33A4.5 4.5 0 1 0 12 5.67Z"
    />
    <path d="M5.08 12H8L9.5 9L12 14.5L13.5 12H18.92" />
</svg>
