<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "activity" (https://lunicons.app) -->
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
        d="M3 12H6.38A1 1 0 0 0 7.28 11.45L8.92 8.16A1 1 0 0 1 10.76 8.29L13.24 15.71A1 1 0 0 0 15.08 15.84L16.72 12.55A1 1 0 0 1 17.62 12H21"
    />
</svg>
