<script lang="ts">
    import { Drawer } from "@shardsui/svelte/drawer";
    import { cn, type WithElementRef } from "$lib/utils.js";
    import { flushSync } from "svelte";
    import type { HTMLAttributes } from "svelte/elements";
    import { SIDEBAR_WIDTH_MOBILE } from "./constants.js";
    import { useSidebar } from "./context.svelte.js";
    import {
        CLOSE_COMMIT_RATIO,
        computeBackdropCloseDrag,
        computeOpenDrag,
        computeReleaseDurationMs,
        DEFAULT_DRAWER_WIDTH_PX,
        hasActiveTextSelection,
        hasBlockingOverlay,
        isInEdgeZone,
        isInsideSwipeExcludedArea,
        isInteractiveElement,
        isIOSTouchDevice,
        OPEN_COMMIT_RATIO,
        resolveSwipeAxisLock,
        shouldCommitSwipe,
        VelocityTracker,
        type SidebarSide,
    } from "./mobile-swipe.js";

    let {
        ref = $bindable(null),
        side = "left",
        class: className,
        children,
        ...restProps
    }: WithElementRef<HTMLAttributes<HTMLDivElement>> & {
        side?: SidebarSide;
    } = $props();

    const sidebar = useSidebar();

    let backdropRef = $state<HTMLElement | null>(null);

    let viewportRef = $state<HTMLElement | null>(null);

    let dragActive = $state(false);

    let dragOffsetPx = $state(0);

    let dragProgress = $state(0);

    let releaseDurationMs = $state<number | null>(null);

    let releaseTimer: ReturnType<typeof setTimeout> | undefined;

    type SwipeSession = {
        mode: "open" | "close";
        startX: number;
        startY: number;
        originX: number;
        fromEdge: boolean;
        locked: "pending" | "horizontal" | "vertical";
        drawerWidth: number;
        velocity: VelocityTracker;
    };

    let session: SwipeSession | null = null;

    function clearReleaseDuration() {
        if (releaseTimer !== undefined) {
            clearTimeout(releaseTimer);
            releaseTimer = undefined;
        }

        releaseDurationMs = null;
    }

    function scheduleReleaseDuration(durationMs: number) {
        clearReleaseDuration();
        releaseDurationMs = durationMs;
        releaseTimer = setTimeout(() => {
            releaseDurationMs = null;
            releaseTimer = undefined;
        }, durationMs + 50);
    }

    function cancelActiveSession() {
        const current = session;

        session = null;

        if (!current || current.locked !== "horizontal") return;

        void ref?.getBoundingClientRect();
        dragActive = false;

        if (current.mode === "open") sidebar.setOpenMobile(false);
    }

    function onTouchStart(event: TouchEvent) {
        if (
            !sidebar.isMobile ||
            sidebar.isInert ||
            event.touches.length !== 1 ||
            event.defaultPrevented
        ) {
            return;
        }

        clearReleaseDuration();

        const touch = event.touches[0];

        if (!touch) return;

        if (!sidebar.openMobile) {
            if (
                hasBlockingOverlay(document, ref) ||
                hasActiveTextSelection(document)
            ) {
                return;
            }

            const fromEdge = isInEdgeZone(
                touch.clientX,
                window.innerWidth,
                side,
            );

            if (
                isInsideSwipeExcludedArea(
                    event.target,
                    side,
                    fromEdge,
                )
            ) {
                return;
            }

            if (
                fromEdge &&
                isIOSTouchDevice() &&
                !isInteractiveElement(event.target) &&
                event.cancelable
            ) {
                event.preventDefault();
            }

            session = {
                mode: "open",
                startX: touch.clientX,
                startY: touch.clientY,
                originX: touch.clientX,
                fromEdge,
                locked: "pending",
                drawerWidth: DEFAULT_DRAWER_WIDTH_PX,
                velocity: new VelocityTracker(
                    touch.clientX,
                    event.timeStamp,
                ),
            };

            return;
        }

        const target =
            event.target instanceof Node ? event.target : null;

        if (!target || ref?.contains(target)) return;

        if (
            !backdropRef?.contains(target) &&
            !viewportRef?.contains(target)
        ) {
            return;
        }

        session = {
            mode: "close",
            startX: touch.clientX,
            startY: touch.clientY,
            originX: touch.clientX,
            fromEdge: false,
            locked: "pending",
            drawerWidth: ref?.offsetWidth || DEFAULT_DRAWER_WIDTH_PX,
            velocity: new VelocityTracker(
                touch.clientX,
                event.timeStamp,
            ),
        };
    }

    function onTouchMove(event: TouchEvent) {
        if (!session) return;

        if (event.touches.length !== 1) {
            cancelActiveSession();

            return;
        }

        const touch = event.touches[0];

        if (!touch) return;

        if (session.locked === "vertical") return;

        if (session.locked === "pending") {
            const dx = touch.clientX - session.startX;
            const dy = touch.clientY - session.startY;

            const expectedSign: 1 | -1 =
                session.mode === "open"
                    ? side === "left"
                        ? 1
                        : -1
                    : side === "left"
                      ? -1
                      : 1;

            session.locked = resolveSwipeAxisLock(
                dx,
                dy,
                expectedSign,
                session.fromEdge,
            );

            if (session.locked !== "horizontal") return;

            session.originX = session.fromEdge
                ? session.startX
                : touch.clientX;
            session.velocity = new VelocityTracker(
                touch.clientX,
                event.timeStamp,
            );

            if (session.mode === "open") {
                const initial = computeOpenDrag(
                    touch.clientX - session.originX,
                    session.drawerWidth,
                    side,
                );

                flushSync(() => {
                    dragActive = true;
                    dragOffsetPx = initial.offsetPx;
                    dragProgress = initial.progress;
                    sidebar.setOpenMobile(true);
                });

                const measured = ref?.offsetWidth ?? 0;

                if (
                    measured > 0 &&
                    measured !== session.drawerWidth
                ) {
                    session.drawerWidth = measured;

                    const adjusted = computeOpenDrag(
                        touch.clientX - session.originX,
                        measured,
                        side,
                    );

                    dragOffsetPx = adjusted.offsetPx;
                    dragProgress = adjusted.progress;
                }
            } else {
                dragActive = true;
                dragOffsetPx = 0;
                dragProgress = 1;
            }
        }

        if (event.cancelable) event.preventDefault();

        session.velocity.push(touch.clientX, event.timeStamp);

        const dragDx = touch.clientX - session.originX;

        const metrics =
            session.mode === "open"
                ? computeOpenDrag(dragDx, session.drawerWidth, side)
                : computeBackdropCloseDrag(
                      dragDx,
                      session.drawerWidth,
                      side,
                  );

        dragOffsetPx = metrics.offsetPx;
        dragProgress = metrics.progress;
    }

    function onTouchEnd(event: TouchEvent) {
        if (!session) return;

        const current = session;

        session = null;

        if (current.locked !== "horizontal") return;

        // Commit the dragged transform before re-enabling transitions so even a 1-frame flick animates smoothly.
        void ref?.getBoundingClientRect();

        const cancelled = event.type === "touchcancel";
        const changed = event.changedTouches[0];
        const endX = changed ? changed.clientX : current.originX;

        const rawVelocityX = cancelled
            ? 0
            : current.velocity.velocityX(endX, event.timeStamp);

        const dragDx = endX - current.originX;

        if (current.mode === "open") {
            const { displacement } = computeOpenDrag(
                dragDx,
                current.drawerWidth,
                side,
            );

            const directionalVelocity =
                side === "left" ? rawVelocityX : -rawVelocityX;

            const commit =
                !cancelled &&
                shouldCommitSwipe(
                    displacement,
                    current.drawerWidth,
                    directionalVelocity,
                    OPEN_COMMIT_RATIO,
                );

            const remaining = commit
                ? Math.max(0, current.drawerWidth - displacement)
                : Math.min(current.drawerWidth, displacement);

            const speed = commit
                ? directionalVelocity
                : -directionalVelocity;

            scheduleReleaseDuration(
                computeReleaseDurationMs(
                    remaining,
                    speed,
                    current.drawerWidth,
                ),
            );
            dragActive = false;

            if (!commit) sidebar.setOpenMobile(false);

            return;
        }

        const { displacement } = computeBackdropCloseDrag(
            dragDx,
            current.drawerWidth,
            side,
        );

        const directionalVelocity =
            side === "left" ? -rawVelocityX : rawVelocityX;

        const commit =
            !cancelled &&
            shouldCommitSwipe(
                displacement,
                current.drawerWidth,
                directionalVelocity,
                CLOSE_COMMIT_RATIO,
            );

        const remaining = commit
            ? Math.max(0, current.drawerWidth - displacement)
            : Math.min(current.drawerWidth, displacement);

        const speed = commit
            ? directionalVelocity
            : -directionalVelocity;

        scheduleReleaseDuration(
            computeReleaseDurationMs(
                remaining,
                speed,
                current.drawerWidth,
            ),
        );
        dragActive = false;

        if (commit) sidebar.setOpenMobile(false);
    }

    $effect(() => {
        window.addEventListener("touchstart", onTouchStart, {
            passive: false,
        });
        window.addEventListener("touchmove", onTouchMove, {
            passive: false,
        });
        window.addEventListener("touchend", onTouchEnd, {
            passive: true,
        });
        window.addEventListener("touchcancel", onTouchEnd, {
            passive: true,
        });

        return () => {
            window.removeEventListener("touchstart", onTouchStart);
            window.removeEventListener("touchmove", onTouchMove);
            window.removeEventListener("touchend", onTouchEnd);
            window.removeEventListener("touchcancel", onTouchEnd);
            clearReleaseDuration();
            session = null;
            dragActive = false;
        };
    });

    const transitionDuration = $derived(
        releaseDurationMs === null
            ? "calc(100ms + 260ms * var(--drawer-swipe-strength, 1))"
            : `${releaseDurationMs}ms`,
    );

    const backdropStyle = $derived(
        dragActive
            ? `transition-duration: ${transitionDuration}; --sidebar-drag-progress: ${dragProgress};`
            : `transition-duration: ${transitionDuration};`,
    );

    const popupStyle = $derived(
        dragActive
            ? `--sidebar-width: ${SIDEBAR_WIDTH_MOBILE}; transition-duration: ${transitionDuration}; --sidebar-drag-x: ${dragOffsetPx}px;`
            : `--sidebar-width: ${SIDEBAR_WIDTH_MOBILE}; transition-duration: ${transitionDuration};`,
    );
</script>

<Drawer.Root
    bind:open={
        () => sidebar.openMobile, (v) => sidebar.setOpenMobile(v)
    }
    swipeDirection={side}
    disablePointerDismissal={dragActive}
>
    <Drawer.Portal>
        <Drawer.Backdrop
            bind:ref={backdropRef}
            data-slot="sidebar-backdrop"
            data-drag-active={dragActive ? "" : undefined}
            class={cn(
                "fixed inset-0 z-50 bg-black/32 backdrop-blur-sm will-change-[opacity]",
                "transition-opacity ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
                "opacity-[calc(1-var(--drawer-swipe-progress,0))]",
                "data-starting-style:opacity-0 data-ending-style:opacity-0",
                "data-swiping:transition-none!",
                "data-drag-active:opacity-(--sidebar-drag-progress,0)! data-drag-active:transition-none!",
            )}
            style={backdropStyle}
        />
        <Drawer.Viewport
            bind:ref={viewportRef}
            data-slot="sidebar-viewport"
            class={cn(
                "fixed inset-0 z-50 flex",
                side === "left" ? "justify-start" : "justify-end",
            )}
        >
            <Drawer.Popup
                bind:ref
                data-sidebar="sidebar"
                data-slot="sidebar"
                data-mobile="true"
                data-drag-active={dragActive ? "" : undefined}
                class={cn(
                    "relative flex h-full w-(--sidebar-width) max-w-[calc(100%-(--spacing(12)))] flex-col bg-sidebar p-0 text-sidebar-foreground shadow-lg/10 will-change-transform outline-none",
                    "transition-transform ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
                    "transform-[translate3d(var(--drawer-swipe-movement-x,0px),0,0)]",
                    "before:pointer-events-none before:absolute before:inset-y-0 before:w-12 before:bg-sidebar",
                    side === "left"
                        ? "border-e before:right-full data-starting-style:transform-[translate3d(-100%,0,0)] data-ending-style:transform-[translate3d(-100%,0,0)]"
                        : "border-s before:left-full data-starting-style:transform-[translate3d(100%,0,0)] data-ending-style:transform-[translate3d(100%,0,0)]",
                    "data-swiping:transition-none!",
                    "data-drag-active:transform-[translate3d(var(--sidebar-drag-x,0px),0,0)]! data-drag-active:transition-none!",
                    className,
                )}
                style={popupStyle}
            >
                <Drawer.Title class="sr-only">Sidebar</Drawer.Title>
                <Drawer.Description class="sr-only">
                    Displays the mobile sidebar.
                </Drawer.Description>
                <div
                    class="flex h-full w-full flex-col"
                    {...restProps}
                >
                    {@render children?.()}
                </div>
            </Drawer.Popup>
        </Drawer.Viewport>
    </Drawer.Portal>
</Drawer.Root>
