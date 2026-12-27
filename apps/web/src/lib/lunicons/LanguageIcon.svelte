<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "language" (https://lunicons.app) -->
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
        d="M3 10C3 12.8 4.64 15.21 7.01 16.33M14.9 5C13.64 3.76 11.91 3 10 3C6.13 3 3 6.13 3 10"
    />
    <path
        d="M10 3C10.87 3 11.65 3.86 12.2 5.24M7.04 11.21C7.02 10.82 7 10.41 7 10C7 6.13 8.34 3 10 3"
    />
    <path d="M3 10L7.29 10" />
    <path
        d="M14 9h4a3 3 0 0 1 3 3v4a3 3 0 0 1-3 3h-.5l.5 2-3-2H14a3 3 0 0 1-3-3v-4a3 3 0 0 1 3-3Z"
    />
    <path d="M13.5 17L16 11L18.5 17" />
    <path d="M15 14H17" />
</svg>
