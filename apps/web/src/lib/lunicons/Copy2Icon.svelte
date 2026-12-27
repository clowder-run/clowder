<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "copy-2" (https://lunicons.app) -->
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
    <path d="M3 17V8a5 5 0 0 1 5-5h9" />
    <rect x="7" y="7" width="14" height="14" rx="4" />
    <path d="M11 12H17" />
    <path d="M11 16H15" />
</svg>
