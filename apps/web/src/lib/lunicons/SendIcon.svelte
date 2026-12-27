<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "send" (https://lunicons.app) -->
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
        d="M19.76 6.18L15.27 17.73A1.5 1.5 0 0 1 12.52 17.82L10.58 13.66A.5.5 0 0 0 10.34 13.42L6.18 11.48A1.5 1.5 0 0 1 6.27 8.73L17.82 4.24A1.5 1.5 0 0 1 19.76 6.18Z"
    />
    <path d="M10.5 13.5L15 9" />
</svg>
