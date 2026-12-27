<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "lock-open" (https://lunicons.app) -->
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
    <path d="M7 9V8a5 5 0 0 1 9.6-1.95" />
    <rect x="4" y="9" width="16" height="12" rx="4" />
    <circle cx="12" cy="14" r="1" />
    <path d="M12 14V17" />
</svg>
