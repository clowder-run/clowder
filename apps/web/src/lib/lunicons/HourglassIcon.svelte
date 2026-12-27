<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "hourglass" (https://lunicons.app) -->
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
    <path d="M5 3H19" />
    <path d="M5 21H19" />
    <path
        d="M7 3V5.95A3 3 0 0 0 7.66 7.82L10.5 11.38A1 1 0 0 1 10.5 12.62L7.66 16.18A3 3 0 0 0 7 18.05V21"
    />
    <path
        d="M17 3V5.95A3 3 0 0 1 16.34 7.82L13.5 11.38A1 1 0 0 0 13.5 12.62L16.34 16.18A3 3 0 0 1 17 18.05V21"
    />
    <path d="M11 18H13" />
</svg>
