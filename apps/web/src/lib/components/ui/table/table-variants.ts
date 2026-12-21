import { tv } from "tailwind-variants";

/** The scrolling box around a table. */
export const tableVariants = tv({
    base: "relative w-full overflow-x-auto",
    defaultVariants: { variant: "default" },
    variants: {
        variant: {
            default: "",
            card: "rounded-xl border bg-card bg-clip-padding shadow-xs/5 before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
        },
    },
});
