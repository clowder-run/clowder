<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "lightning" (https://lunicons.app) -->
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
        d="M12.26 5.74L6.84 12.37C6.6 12.67 6.55 13.08 6.71 13.43C6.88 13.77 7.23 14 7.61 14L10.81 14C10.98 14 11.15 14.08 11.26 14.21C11.37 14.34 11.42 14.51 11.4 14.68L11 17.5C10.95 17.94 11.18 18.35 11.59 18.53C11.99 18.71 12.46 18.6 12.74 18.26L18.16 11.63C18.4 11.33 18.45 10.92 18.29 10.57C18.12 10.23 17.77 10 17.39 10L14.19 10C14.02 10 13.85 9.92 13.74 9.79C13.63 9.66 13.58 9.49 13.6 9.32L14 6.5C14.05 6.06 13.82 5.65 13.41 5.47C13.01 5.29 12.54 5.4 12.26 5.74Z"
    />
</svg>
