<script lang="ts">
    import type { SVGAttributes } from "svelte/elements";

    const props: SVGAttributes<SVGSVGElement> = $props();
</script>

<!-- Lunicons "rocket-launch" (https://lunicons.app) -->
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
        d="M12 3.0C15.8 4.6 16.0 5.8 16.0 9.0C16.0 12.2 14.899999999999999 12.6 14.2 14.0H9.8C9.100000000000001 12.6 8.0 12.2 8.0 9.0C8.0 5.8 8.2 4.6 12 3.0Z"
    />
    <path
        d="M15.844 10.8C18.924 11.4 18.8 13.6 18.8 15.5A.7 .7 0 0 1 17.900000000000002 16.099999999999998L14.5 13.6"
    />
    <path
        d="M8.16 10.8C5.08 11.4 5.2 13.6 5.2 15.5C5.22 15.71 5.33 15.9 5.51 16.01C5.68 16.13 5.9 16.16 6.1 16.1L9.5 13.6"
    />
    <path d="M12 9h0" />
    <path
        d="M12 20.6C11.37 19.0 11.1 20.299999999999997 11.1 19.099999999999998A0.9 0.9 0 0 1 12.9 19.099999999999998C12.9 20.299999999999997 12.63 19.0 12 20.6Z"
    />
</svg>
