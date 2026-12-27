<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "broom" (https://lunicons.app) -->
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
    <path d="M18.05 3.02L13.81 9.8" />
    <path
        d="M12.25 8.83L15.37 10.78C15.71 10.99 15.89 11.39 15.83 11.78L14.59 19.62C14.51 20.12 14.19 20.54 13.73 20.75C13.27 20.96 12.74 20.93 12.31 20.66L4.71 15.91C4.28 15.64 4.02 15.18 4.01 14.68C3.99 14.17 4.23 13.69 4.65 13.41L11.15 8.86C11.47 8.63 11.91 8.62 12.25 8.83Z"
    />
    <path d="M6.81 17.22L8.14 15.1" />
    <path d="M10.21 19.34L11.53 17.22" />
</svg>
