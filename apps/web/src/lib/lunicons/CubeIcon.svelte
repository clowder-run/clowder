<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "cube" (https://lunicons.app) -->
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
        d="M12.89 3.45L18.89 6.45A2 2 0 0 1 20 8.24V15.76A2 2 0 0 1 18.89 17.55L12.89 20.55A2 2 0 0 1 11.11 20.55L5.11 17.55A2 2 0 0 1 4 15.76V8.24A2 2 0 0 1 5.11 6.45L11.11 3.45A2 2 0 0 1 12.89 3.45Z"
    />
    <path d="M4 7L12 11L20 7" />
    <path d="M12 11V21" />
</svg>
