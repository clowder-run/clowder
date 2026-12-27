<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "message-circle" (https://lunicons.app) -->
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
        d="M7.76 17.78A8 8 0 1 0 4.94 14.76L4.16 18.02A1 1 0 0 0 5.67 19.1L7.76 17.78Z"
    />
    <path d="M8 11h0" />
    <path d="M12 11h0" />
    <path d="M16 11h0" />
</svg>
