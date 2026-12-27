<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "redo" (https://lunicons.app) -->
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
        d="M20 13L18.49 11.49C16.06 9.06 12.41 8.34 9.24 9.65C6.07 10.97 4 14.06 4 17.49"
    />
    <path d="M20 7L20 13L14 13" />
</svg>
