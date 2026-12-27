<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "upload" (https://lunicons.app) -->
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
    <path d="M4 14v3a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-3" />
    <path d="M12 15V3" />
    <path d="M7 8L12 3L17 8" />
</svg>
