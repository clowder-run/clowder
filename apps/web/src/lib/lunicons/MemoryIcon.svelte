<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "memory" (https://lunicons.app) -->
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
    <rect x="3" y="5" width="18" height="11" rx="2" />
    <path d="M8 9V12" />
    <path d="M12 9V12" />
    <path d="M16 9V12" />
    <path d="M7 16V19" />
    <path d="M12 16V19" />
    <path d="M17 16V19" />
</svg>
