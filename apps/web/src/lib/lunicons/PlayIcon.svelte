<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "play" (https://lunicons.app) -->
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
        d="M9.74 6.14L16.96 10.26A2 2 0 0 1 16.96 13.74L9.74 17.86A2.5 2.5 0 0 1 6 15.69V8.31A2.5 2.5 0 0 1 9.74 6.14Z"
    />
</svg>
