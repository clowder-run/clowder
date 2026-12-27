<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "home" (https://lunicons.app) -->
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
        d="M4 17V11A2 2 0 0 1 4.8 9.4L10.2 5.35A3 3 0 0 1 13.8 5.35L19.2 9.4A2 2 0 0 1 20 11V17A3 3 0 0 1 17 20H7A3 3 0 0 1 4 17Z"
    />
    <path d="M12 13V16" />
</svg>
