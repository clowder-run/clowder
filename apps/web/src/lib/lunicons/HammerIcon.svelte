<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "hammer" (https://lunicons.app) -->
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
        d="M10.73 4.37C11.51 3.59 12.78 3.59 13.56 4.37L14.62 5.43L13.56 6.49L17.45 10.38C19.57 12.5 19.92 15.68 17.45 18.86Q16.92 16.21 14.27 13.56L8.26 19.57C7.48 20.35 6.21 20.35 5.43 19.57C4.65 18.79 4.65 17.52 5.43 16.74L11.44 10.73L7.9 7.2L10.73 4.37Z"
    />
    <path d="M7.9 14.27L10.73 17.1" />
</svg>
