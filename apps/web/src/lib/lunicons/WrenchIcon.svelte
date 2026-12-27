<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "wrench" (https://lunicons.app) -->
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
        d="M12.35 4.58C13.87 3.06 16.12 2.72 17.97 3.56L14.47 7.05C13.79 7.74 13.79 8.84 14.47 9.53C15.16 10.21 16.26 10.21 16.95 9.53L20.44 6.03C21.28 7.88 20.94 10.13 19.42 11.65C17.98 13.1 15.86 13.47 14.06 12.76L10.86 15.97C11.22 17.3 10.88 18.78 9.83 19.83C8.27 21.39 5.74 21.39 4.17 19.83C2.61 18.26 2.61 15.73 4.17 14.17C5.22 13.12 6.7 12.78 8.03 13.14L11.24 9.94C10.53 8.14 10.9 6.02 12.35 4.58Z"
    />
    <path d="M7 17h0" />
</svg>
