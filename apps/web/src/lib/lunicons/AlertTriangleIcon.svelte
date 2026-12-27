<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "alert-triangle" (https://lunicons.app) -->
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
        d="M13.33 4.01L20.75 18.07A2 2 0 0 1 18.98 21H5.02A2 2 0 0 1 3.25 18.07L10.67 4.01A1.5 1.5 0 0 1 13.33 4.01Z"
    />
    <path d="M12 10V13" />
    <path d="M12 17h0" />
</svg>
