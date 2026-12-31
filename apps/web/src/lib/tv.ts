import { twMerge } from "tailwind-merge";
import { tv as tvLite } from "tailwind-variants/lite";

export type { VariantProps } from "tailwind-variants/lite";

function mergedTv(options: Parameters<typeof tvLite>[0]) {
    const variants = tvLite({ ...options, slots: undefined, extend: undefined });

    return Object.assign(
        (props?: Parameters<typeof variants>[0]) => twMerge(variants(props)),
        variants,
    );
}

/** `tailwind-variants` merging through the `tailwind-merge` that `cn` uses: its full build brings another. No slots. */
// SAFETY: `tvLite` with its classes merged. No component here uses slots, for which it returns an object instead.
export const tv = mergedTv as typeof tvLite;
