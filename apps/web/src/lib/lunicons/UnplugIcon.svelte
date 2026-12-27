<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "unplug" (https://lunicons.app) -->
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
        d="M13.17 5.17L11.76 6.59L17.41 12.24L18.83 10.83A4 4 0 0 0 13.17 5.17Z"
    />
    <path
        d="M5.17 13.17L6.59 11.76L12.24 17.41L10.83 18.83A4 4 0 0 1 5.17 13.17Z"
    />
    <path d="M13.17 8L11.29 9.88" />
    <path d="M16 10.83L14.12 12.71" />
    <path d="M18.83 5.17L20.98 3.02" />
    <path d="M5.17 18.83L3.02 20.98" />
</svg>
