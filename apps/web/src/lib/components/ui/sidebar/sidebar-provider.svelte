<script lang="ts">
    import type { HTMLAttributes } from "svelte/elements";
    import { TooltipProvider } from "$lib/components/ui/tooltip";
    import { cn, type WithElementRef } from "$lib/utils.js";
    import {
        SIDEBAR_COOKIE_MAX_AGE,
        SIDEBAR_COOKIE_NAME,
        SIDEBAR_WIDTH,
        SIDEBAR_WIDTH_ICON,
    } from "./constants.js";
    import { setSidebar } from "./context.svelte.js";

    let {
        ref = $bindable(null),
        open = $bindable(true),
        persist = true,
        onOpenChange = () => {},
        class: className,
        style,
        children,
        ...restProps
    }: WithElementRef<HTMLAttributes<HTMLDivElement>> & {
        open?: boolean;
        /** Whether toggling is remembered across page loads. */
        persist?: boolean;
        onOpenChange?: (open: boolean) => void;
    } = $props();

    const sidebar = setSidebar({
        open: () => open,
        setOpen: (value: boolean) => {
            open = value;
            onOpenChange(value);

            if (!persist) return;

            // This sets the cookie to keep the sidebar state.
            document.cookie = `${SIDEBAR_COOKIE_NAME}=${open}; path=/; max-age=${SIDEBAR_COOKIE_MAX_AGE}`;
        },
        isInert: () => Boolean(ref?.closest("[inert]")),
    });

    function handleWindowKeydown(event: KeyboardEvent) {
        // An inert sidebar (the landing page's hero) answers only scripted keys, never a visitor's.
        if (event.isTrusted && ref?.closest("[inert]")) return;

        sidebar.handleShortcutKeydown(event);
    }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<TooltipProvider delay={0}>
    <div
        data-slot="sidebar-wrapper"
        style="--sidebar-width: {SIDEBAR_WIDTH}; --sidebar-width-icon: {SIDEBAR_WIDTH_ICON}; {style}"
        class={cn(
            "group/sidebar-wrapper flex min-h-svh w-full has-data-[variant=inset]:bg-sidebar",
            className,
        )}
        bind:this={ref}
        {...restProps}
    >
        {@render children?.()}
    </div>
</TooltipProvider>
