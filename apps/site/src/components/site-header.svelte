<script lang="ts">
    import ChevronDown from "$lib/lunicons/ChevronDownIcon.svelte";
    import Close from "$lib/lunicons/XIcon.svelte";
    import Github from "$lib/lunicons/BrandGithubIcon.svelte";
    import Menu from "$lib/lunicons/MenuIcon.svelte";
    import ArrowUpRight from "$lib/lunicons/ArrowUpRightIcon.svelte";
    import Search from "$lib/lunicons/SearchIcon.svelte";
    import Moon from "$lib/lunicons/MoonIcon.svelte";
    import Sun from "$lib/lunicons/SunIcon.svelte";
    import { onMount, tick } from "svelte";
    import { fade } from "svelte/transition";
    import ClowderFavicon from "$lib/components/clowder-favicon.svelte";
    import ClowderLogo from "$lib/components/clowder-logo.svelte";
    import { buttonVariants } from "$lib/components/ui/button";
    import ThemeHint from "./theme-hint.svelte";
    import {
        apiReferenceRoute,
        appName,
        docsRoute,
        gitConfig,
    } from "@/lib/shared";

    // The header of every page. Outside the docs its bottom edge dissolves into the page in squares once you scroll.

    const github = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;

    const quickstart = `${docsRoute}/quickstart`;

    const links = [
        { text: "Templates", url: "/templates" },
        { text: "Compare", url: "/vs" },
        { text: "API", url: apiReferenceRoute },
        { text: "Pricing", url: "/pricing" },
        { text: "Changelog", url: `${github}/releases` },
    ];

    const guides = [
        {
            text: "Deploy",
            detail: "Git, images, Compose, Sandboxes and templates",
            url: `${docsRoute}/deploy/images`,
        },
        {
            text: "Clusters",
            detail: "Uncloud or Kubernetes",
            url: `${docsRoute}/clusters/create`,
        },
        {
            text: "Self-hosting",
            detail: "Install, back up and upgrade",
            url: `${docsRoute}/self-hosting/install`,
        },
        {
            text: "Infrastructure as code",
            detail: "Manage projects with Alchemy",
            url: `${docsRoute}/iac/alchemy`,
        },
        {
            text: "Connections",
            detail: "Git servers and S3 providers",
            url: `${docsRoute}/connections/git`,
        },
        {
            text: "Organization",
            detail: "Members, SSO and API keys",
            url: `${docsRoute}/organization/members`,
        },
    ];

    const iconButton = buttonVariants({
        variant: "ghost",
        size: "icon-lg",
        class: "text-muted-foreground",
    });

    const navLink = buttonVariants({
        variant: "ghost",
        class: "text-muted-foreground",
    });

    // Solid, since the dither shows through the outline's own background.
    const menuButton = buttonVariants({
        variant: "outline",
        size: "icon-xl",
        class: "bg-background hover:bg-background sm:size-11 dark:bg-background dark:hover:bg-background",
    });

    const isExternal = (url: string) => url.startsWith("https://");

    const newTab = (url: string) =>
        isExternal(url)
            ? { target: "_blank", rel: "noreferrer noopener" }
            : {};

    const loadSearch = () => import("./site-search.svelte");

    // The popover and toggles are as much code as the rest of the header, and few visitors open them.
    const loadThemePopover = () =>
        import("./site-theme-popover.svelte");

    const loadAppearance = () => import("./site-appearance.svelte");

    // Same accents and swatches as apps/web/src/lib/theme.svelte.ts; Layout.astro lists the names too.
    const accents = [
        {
            value: "violet",
            label: "Violet",
            color: "oklch(0.52 0.19 305)",
        },
        {
            value: "lime",
            label: "Lime",
            color: "oklch(0.86 0.2 128)",
        },
        {
            value: "teal",
            label: "Teal",
            color: "oklch(0.9134 0.502 206.38)",
        },
        { value: "sky", label: "Sky", color: "oklch(0.68 0.14 240)" },
        {
            value: "pink",
            label: "Pink",
            color: "oklch(0.7 0.18 350)",
        },
        {
            value: "orange",
            label: "Orange",
            color: "oklch(0.68 0.19 45)",
        },
        {
            value: "mono",
            label: "Monochrome",
            color: "oklch(0.97 0 0)",
        },
    ];

    // Read on mount, after Layout.astro's head script has applied both.
    let theme = $state("dark");

    let accent = $state("violet");

    let themeOpen = $state(false);

    let themeButton = $state<HTMLButtonElement>();

    // Stays mounted once loaded, so closing animates and reopening is instant.
    let themePopover =
        $state<
            Awaited<ReturnType<typeof loadThemePopover>>["default"]
        >();

    // The popover closes itself as its button is pressed, which the click that follows must not undo.
    let openAtPress = false;

    // Unset by Escape or a press elsewhere, which may come while the popover still loads.
    let themeWanted = false;

    let themeError = $state(false);

    // Loaded again each time the menu opens, in case it failed.
    let appearance = $state<ReturnType<typeof loadAppearance>>();

    // Points at the theme button until it's opened, dismissed, or an accent was already picked.
    let themeHint = $state(false);

    let scrolled = $state(false);

    let docsOpen = $state(false);

    let menu = $state<HTMLDialogElement>();

    // Its content is built when it first opens: hydrating it with the page would slow every page down.
    let menuUsed = $state(false);

    let searchOpen = $state(false);

    // Stays mounted once opened, so closing animates and reopening is instant.
    let searchPromise = $state<ReturnType<typeof loadSearch>>();

    function ensureSearch() {
        searchPromise ??= loadSearch();
    }

    async function ensureThemePopover() {
        themePopover ??= (await loadThemePopover()).default;
    }

    // Pressing the button reports a failure.
    const preloadTheme = () =>
        void ensureThemePopover().catch(() => {});

    async function toggleTheme(event: MouseEvent) {
        // The keyboard clicks without pressing the pointer.
        if (event.detail === 0 ? themeOpen : openAtPress) {
            themeOpen = false;

            return;
        }

        dismissThemeHint();
        themeError = false;
        themeWanted = true;

        try {
            await ensureThemePopover();
        } catch {
            themeError = themeWanted;

            return;
        }

        // Mounted closed first: one that starts open slides in from the page's corner.
        await tick();
        themeOpen = themeWanted;
    }

    async function openMenu() {
        menuUsed = true;
        appearance = loadAppearance();
        // The dialog focuses its first button as it opens.
        await tick();
        menu?.showModal();
    }

    function openSearch() {
        menu?.close();
        ensureSearch();
        searchOpen = true;
    }

    onMount(() => {
        const update = () => {
            scrolled = window.scrollY >= 8;
        };

        update();
        accent = document.documentElement.dataset.accent ?? "violet";
        window.addEventListener("scroll", update, { passive: true });

        // Throws when the browser blocks storage.
        try {
            theme = localStorage.getItem("theme") ?? "dark";
        } catch {}

        // Not with the header itself: together they'd block the page as it loads.
        const hintTimer = setTimeout(() => {
            try {
                themeHint =
                    !document.documentElement.dataset.accent &&
                    !localStorage.getItem("theme-hint-seen");
            } catch {}
        }, 1000);

        return () => {
            clearTimeout(hintTimer);
            window.removeEventListener("scroll", update);
        };
    });

    function dismissThemeHint() {
        themeHint = false;

        try {
            localStorage.setItem("theme-hint-seen", "1");
        } catch {}
    }

    /** Saved where the docs' theme provider (next-themes) keeps it; Layout.astro applies it on load. */
    function setTheme(value: string) {
        const root = document.documentElement;

        const resolved =
            value === "system"
                ? matchMedia("(prefers-color-scheme: dark)").matches
                    ? "dark"
                    : "light"
                : value;

        theme = value;
        root.classList.remove("light", "dark");
        root.classList.add(resolved);
        root.style.colorScheme = resolved;

        try {
            localStorage.setItem("theme", value);
        } catch {}

        // next-themes only hears of changes from other tabs, and the docs' React side follows it.
        dispatchEvent(
            new StorageEvent("storage", {
                key: "theme",
                newValue: value,
            }),
        );
    }

    /** Layout.astro applies it on load. */
    function setAccent(value: string) {
        accent = value;
        document.documentElement.dataset.accent = value;
        document.cookie = `accent=${value}; path=/; max-age=31536000; samesite=lax`;
    }
</script>

<svelte:window
    onpointerdowncapture={() => {
        openAtPress = themeOpen;
        themeWanted = false;
        themeError = false;
    }}
    onkeydown={(event) => {
        if (event.key === "Escape") {
            docsOpen = false;
            themeWanted = false;
        }

        if (
            (event.ctrlKey || event.metaKey) &&
            event.key.toLowerCase() === "k"
        ) {
            event.preventDefault();

            if (searchOpen) searchOpen = false;
            else openSearch();
        }
    }}
/>

<!-- The phone menu would keep the page inert behind it once the window is wide enough to hide it. -->
<svelte:document
    {@attach () => {
        const wide = matchMedia("(min-width: 64rem)");
        const close = () => menu?.close();

        wide.addEventListener("change", close);

        return () => wide.removeEventListener("change", close);
    }}
/>

{#snippet brand()}
    <a
        href="/"
        class="inline-flex items-center gap-2.5 font-semibold"
    >
        <ClowderLogo class="size-6 text-primary" />
        {appName}
    </a>
{/snippet}

{#snippet externalIcon(url: string, className: string)}
    {#if isExternal(url)}
        <ArrowUpRight class={className} aria-hidden="true" />
        <span class="sr-only">(opens in a new tab)</span>
    {/if}
{/snippet}

{#snippet searchButton(className: string)}
    <button
        type="button"
        aria-label="Search"
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+K Meta+K"
        class={className}
        onpointerenter={ensureSearch}
        onfocus={ensureSearch}
        onclick={openSearch}
    >
        <Search aria-hidden="true" />
    </button>
{/snippet}

<ClowderFavicon />

<header id="site-header" class="sticky top-0 z-40 bg-background">
    <dither-field
        pattern="edge"
        class={[
            "transition-opacity duration-200",
            !scrolled && "opacity-0",
        ]}
    ></dither-field>
    <nav
        aria-label="Main"
        class="mx-auto flex h-16 w-full max-w-6xl items-center px-6"
    >
        {@render brand()}
        <ul class="ms-6 flex items-center gap-1 max-lg:hidden">
            <li
                class="relative"
                onpointerenter={({ pointerType }) => {
                    if (pointerType === "mouse") docsOpen = true;
                }}
                onpointerleave={() => (docsOpen = false)}
                onfocusin={() => (docsOpen = true)}
                onfocusout={({ currentTarget, relatedTarget }) => {
                    if (
                        !(relatedTarget instanceof Node) ||
                        !currentTarget.contains(relatedTarget)
                    )
                        docsOpen = false;
                }}
            >
                <a
                    href={docsRoute}
                    aria-expanded={docsOpen}
                    data-pressed={docsOpen ? "" : undefined}
                    class={navLink}
                >
                    Docs
                    <ChevronDown
                        class={[
                            "size-3 transition-transform",
                            docsOpen && "rotate-180",
                        ]}
                        aria-hidden="true"
                    />
                </a>
                {#if docsOpen}
                    <!-- The padding keeps the pointer inside on its way down to the panel. -->
                    <div
                        class="absolute top-full left-0 w-[44rem] pt-2"
                        transition:fade={{ duration: 120 }}
                    >
                        <div
                            class="flex gap-2 rounded-2xl border bg-popover p-2 shadow-xl"
                        >
                            <a
                                href={quickstart}
                                class="relative isolate flex w-52 shrink-0 flex-col justify-end overflow-hidden rounded-xl border bg-background p-4 hover:border-input"
                            >
                                <dither-field
                                    pattern="corner"
                                ></dither-field>
                                <span class="text-sm font-medium">
                                    Quickstart
                                </span>
                                <span
                                    class="text-sm text-foreground/75"
                                >
                                    From a fresh server to your first
                                    deploy
                                </span>
                            </a>
                            <ul class="grid flex-1 grid-cols-2">
                                {#each guides as guide (guide.url)}
                                    <li>
                                        <a
                                            href={guide.url}
                                            class="flex h-full flex-col rounded-xl px-3 py-2.5 text-sm transition-colors hover:bg-accent"
                                        >
                                            <span class="font-medium">
                                                {guide.text}
                                            </span>
                                            <span
                                                class="text-muted-foreground"
                                            >
                                                {guide.detail}
                                            </span>
                                        </a>
                                    </li>
                                {/each}
                            </ul>
                        </div>
                    </div>
                {/if}
            </li>
            {#each links as link (link.url)}
                <li>
                    <a
                        href={link.url}
                        class={navLink}
                        {...newTab(link.url)}
                    >
                        {link.text}
                        {@render externalIcon(link.url, "size-3")}
                    </a>
                </li>
            {/each}
        </ul>
        <div class="ms-auto flex items-center gap-1">
            <div class="contents max-lg:hidden">
                {@render searchButton(iconButton)}
                <div class="relative">
                    <button
                        bind:this={themeButton}
                        type="button"
                        aria-label="Theme"
                        aria-haspopup="dialog"
                        aria-expanded={themeOpen}
                        class={[
                            iconButton,
                            "w-auto gap-1 px-2.5 sm:w-auto",
                        ]}
                        onpointerenter={preloadTheme}
                        onfocus={preloadTheme}
                        onclick={toggleTheme}
                    >
                        <Sun class="dark:hidden" aria-hidden="true" />
                        <Moon
                            class="not-dark:hidden"
                            aria-hidden="true"
                        />
                        <ChevronDown
                            class={[
                                "size-3 transition-transform",
                                themeOpen && "rotate-180",
                            ]}
                            aria-hidden="true"
                        />
                    </button>
                    {#if themeError}
                        <p
                            role="alert"
                            class="absolute top-full right-0 mt-2 w-64 rounded-xl border bg-popover px-4 py-3 text-sm shadow-lg"
                        >
                            Unable to load the theme options. Reload
                            the page to try again.
                        </p>
                    {/if}
                    {#if themePopover}
                        {@const ThemePopover = themePopover}
                        <ThemePopover
                            bind:open={themeOpen}
                            anchor={themeButton}
                            {theme}
                            {accent}
                            {accents}
                            ontheme={setTheme}
                            onaccent={setAccent}
                        />
                    {/if}
                    <!-- It would cover the docs panel, and closes it when the pointer crosses over. -->
                    {#if themeHint && !docsOpen}
                        <ThemeHint
                            {accents}
                            ondismiss={dismissThemeHint}
                        />
                    {/if}
                </div>
                <a
                    href={github}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label="GitHub"
                    class={iconButton}
                >
                    <Github aria-hidden="true" />
                </a>
            </div>
            <a
                href={quickstart}
                class={buttonVariants({ size: "lg", class: "ms-2" })}
            >
                Get started
            </a>
            <button
                type="button"
                aria-label="Open menu"
                aria-haspopup="dialog"
                class={[iconButton, "-me-2 lg:hidden"]}
                onclick={openMenu}
            >
                <Menu aria-hidden="true" />
            </button>
        </div>
    </nav>
</header>

<!-- The phone menu, over the whole page. -->
<dialog
    bind:this={menu}
    aria-label="Menu"
    class="isolate m-0 h-dvh max-h-none w-full max-w-none flex-col overflow-hidden bg-background text-foreground open:flex"
>
    {#if menuUsed}
        <dither-field pattern="menu"></dither-field>
        <div
            class="flex h-16 shrink-0 items-center justify-between px-6"
        >
            {@render brand()}
            <button
                type="button"
                aria-label="Close menu"
                class={[iconButton, "-me-2"]}
                onclick={() => menu?.close()}
            >
                <Close aria-hidden="true" />
            </button>
        </div>
        <ul class="flex-1 overflow-y-auto px-6 py-4">
            {#each [{ text: "Docs", url: docsRoute }, ...links, { text: "GitHub", url: github }] as link (link.url)}
                <li>
                    <a
                        href={link.url}
                        class="flex items-center gap-2 py-2 text-3xl font-semibold tracking-tight"
                        {...newTab(link.url)}
                    >
                        {link.text}
                        {@render externalIcon(link.url, "size-5")}
                    </a>
                </li>
            {/each}
        </ul>
        <!-- As tall as its two rows, so the links don't move when they load. -->
        <div class="flex min-h-19 shrink-0 flex-col gap-3 px-6">
            {#await appearance then { default: Appearance }}
                <Appearance
                    {theme}
                    {accent}
                    {accents}
                    ontheme={setTheme}
                    onaccent={setAccent}
                />
            {:catch}
                <p class="text-sm text-muted-foreground">
                    Unable to load the theme options. Reload the page
                    to try again.
                </p>
            {/await}
        </div>
        <div class="flex shrink-0 gap-2 p-6">
            <a
                href={quickstart}
                class={buttonVariants({
                    size: "xl",
                    class: "flex-1 sm:h-11",
                })}
            >
                Get started
            </a>
            {@render searchButton(menuButton)}
        </div>
    {/if}
</dialog>

{#if searchPromise}
    {#await searchPromise then { default: SiteSearch }}
        <SiteSearch bind:open={searchOpen} />
    {:catch}
        {#if searchOpen}
            <div
                role="alert"
                class="fixed right-4 bottom-4 z-50 flex items-center gap-3 rounded-xl border bg-popover px-4 py-3 text-sm shadow-lg"
            >
                <span>Unable to load search.</span>
                <button
                    type="button"
                    class={buttonVariants({
                        size: "sm",
                        variant: "outline",
                    })}
                    onclick={() => {
                        searchPromise = loadSearch();
                    }}
                >
                    Retry
                </button>
                <button
                    type="button"
                    aria-label="Dismiss"
                    class={buttonVariants({
                        size: "icon-sm",
                        variant: "ghost",
                    })}
                    onclick={() => {
                        searchOpen = false;
                        searchPromise = undefined;
                    }}
                >
                    <Close class="size-4" aria-hidden="true" />
                </button>
            </div>
        {/if}
    {/await}
{/if}
