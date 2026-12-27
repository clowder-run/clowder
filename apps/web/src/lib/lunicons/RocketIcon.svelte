<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "rocket" (https://lunicons.app) -->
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
        d="M11.06 7.28H11.06L12.4 5.94C14.52 3.82 18.03 2.86 20.5 3.5C21.14 5.97 20.18 9.48 18.06 11.6L16.72 12.94H16.72C16.9 15.4 16.1 18.4 13.6 19.6Q12.09 20.06 11.46 19.52Q11 19.12 11 18.2V15L9 13H5.8Q4.88 13 4.48 12.54Q3.94 11.91 4.4 10.4C5.6 7.9 8.6 7.1 11.06 7.28Z"
    />
    <path d="M15.61 3.92C16.78 5.74 18.27 7.22 20.08 8.39" />
    <path
        d="M3 21C4.31 20.47 5.78 19.64 6.41 19C6.8 18.61 6.8 17.98 6.41 17.59C6.02 17.2 5.39 17.2 5 17.59C4.36 18.22 3.53 19.69 3 21Z"
    />
    <path d="M14 10h0" />
</svg>
