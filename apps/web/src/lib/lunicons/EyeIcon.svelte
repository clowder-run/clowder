<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "eye" (https://lunicons.app) -->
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
        d="M3 12c2-4.3 5.3-7 9-7s7 2.7 9 7c-2 4.3-5.3 7-9 7s-7-2.7-9-7Z"
    />
    <circle cx="12" cy="12" r="3" />
</svg>
