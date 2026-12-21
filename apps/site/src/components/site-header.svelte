<script lang="ts">
    import ChevronDown from "phosphor-svelte/lib/CaretDownIcon";
    import Close from "phosphor-svelte/lib/XIcon";
    import Github from "phosphor-svelte/lib/GithubLogoIcon";
    import Menu from "phosphor-svelte/lib/ListIcon";
    import ArrowUpRight from "phosphor-svelte/lib/ArrowUpRightIcon";
    import Search from "phosphor-svelte/lib/MagnifyingGlassIcon";
    import Moon from "phosphor-svelte/lib/MoonIcon";
    import Sun from "phosphor-svelte/lib/SunIcon";
    import { onMount } from "svelte";
    import { fade } from "svelte/transition";
    import ClowderLogo from "$lib/components/clowder-logo.svelte";
    import { buttonVariants } from "$lib/components/ui/button";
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

    let scrolled = $state(false);

    let docsOpen = $state(false);

    let menu = $state<HTMLDialogElement>();

    let searchOpen = $state(false);

    // Stays mounted once opened, so closing animates and reopening is instant.
    let searchPromise = $state<ReturnType<typeof loadSearch>>();

    function ensureSearch() {
        searchPromise ??= loadSearch();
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
        window.addEventListener("scroll", update, { passive: true });

        return () => window.removeEventListener("scroll", update);
    });

    /** Saved where the docs' theme provider (next-themes) keeps it; Layout.astro applies it on load. */
    function toggleTheme() {
        const root = document.documentElement;

        const theme = root.classList.contains("dark")
            ? "light"
            : "dark";

        root.classList.remove("light", "dark");
        root.classList.add(theme);
        root.style.colorScheme = theme;
        localStorage.setItem("theme", theme);
        // next-themes only hears of changes from other tabs, and the docs' React side follows it.
        dispatchEvent(
            new StorageEvent("storage", {
                key: "theme",
                newValue: theme,
            }),
        );
    }
</script>

<svelte:window
    onkeydown={(event) => {
        if (event.key === "Escape") docsOpen = false;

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
        <ArrowUpRight
            weight="bold"
            class={className}
            aria-hidden="true"
        />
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
        <Search weight="bold" aria-hidden="true" />
    </button>
{/snippet}

{#snippet themeButton(className: string)}
    <button
        type="button"
        aria-label="Toggle theme"
        class={className}
        onclick={toggleTheme}
    >
        <Sun weight="bold" class="dark:hidden" aria-hidden="true" />
        <Moon
            weight="bold"
            class="not-dark:hidden"
            aria-hidden="true"
        />
    </button>
{/snippet}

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
                        weight="bold"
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
                {@render themeButton(iconButton)}
                <a
                    href={github}
                    target="_blank"
                    rel="noreferrer noopener"
                    aria-label="GitHub"
                    class={iconButton}
                >
                    <Github weight="fill" aria-hidden="true" />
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
                onclick={() => menu?.showModal()}
            >
                <Menu weight="bold" aria-hidden="true" />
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
    <dither-field pattern="menu"></dither-field>
    <div class="flex h-16 shrink-0 items-center justify-between px-6">
        {@render brand()}
        <button
            type="button"
            aria-label="Close menu"
            class={[iconButton, "-me-2"]}
            onclick={() => menu?.close()}
        >
            <Close weight="bold" aria-hidden="true" />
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
        {@render themeButton(menuButton)}
    </div>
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
                    class="text-muted-foreground hover:text-foreground"
                    onclick={() => {
                        searchOpen = false;
                        searchPromise = undefined;
                    }}
                >
                    <Close
                        weight="bold"
                        class="size-4"
                        aria-hidden="true"
                    />
                </button>
            </div>
        {/if}
    {/await}
{/if}
