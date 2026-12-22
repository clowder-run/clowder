<script lang="ts">
    import ConnectionField from "$lib/components/clusters/connection-field.svelte";
    import BucketIcon from "$lib/components/shared/bucket-icon.svelte";
    import WrapText from "$lib/components/shared/wrap-text-icon.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import { Frame, FramePanel } from "$lib/components/ui/frame";
    import { Input } from "$lib/components/ui/input";
    import { Kbd } from "$lib/components/ui/kbd";
    import {
        VariableHeader,
        VariableRow,
        VariableValue,
    } from "$lib/components/ui/variable";
    import SettingsTitle from "$lib/components/canvas/panel/settings/settings-title.svelte";
    import ArrowRight from "phosphor-svelte/lib/ArrowRightIcon";
    import Braces from "phosphor-svelte/lib/BracketsCurlyIcon";
    import ChevronDown from "phosphor-svelte/lib/CaretDownIcon";
    import CircleCheck from "phosphor-svelte/lib/CheckCircleIcon";
    import Copy from "phosphor-svelte/lib/CopyIcon";
    import Box from "phosphor-svelte/lib/CubeIcon";
    import EllipsisVertical from "phosphor-svelte/lib/DotsThreeVerticalIcon";
    import Download from "phosphor-svelte/lib/DownloadSimpleIcon";
    import Globe from "phosphor-svelte/lib/GlobeIcon";
    import Server from "phosphor-svelte/lib/HardDrivesIcon";
    import Heartbeat from "phosphor-svelte/lib/HeartbeatIcon";
    import IconContext from "phosphor-svelte/lib/IconContext";
    import Link2 from "phosphor-svelte/lib/LinkSimpleIcon";
    import Search from "phosphor-svelte/lib/MagnifyingGlassIcon";
    import Pencil from "phosphor-svelte/lib/PencilSimpleIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Layers from "phosphor-svelte/lib/StackIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import type { Snippet } from "svelte";

    // The landing page's feature cards: each one is a crop of the canvas resource panel
    // (apps/web/src/lib/components/canvas/panel), built from the web app's own components with the
    // markup of the tab it shows, so the cards look exactly like the dashboard.

    const serviceTabs = [
        "Deployments",
        "Variables",
        "Compose",
        "Metrics",
        "Logs",
        "Terminal",
        "Settings",
    ];

    const variables = [
        ["DATABASE_URL", "{{ postgresql.DATABASE_URL }}"],
        ["REDIS_URL", "{{ redis.REDIS_URL }}"],
        ["S3_ENDPOINT", "{{ uploads.S3_ENDPOINT }}"],
        ["S3_BUCKET", "{{ uploads.S3_BUCKET }}"],
        ["SESSION_SECRET", undefined],
        ["NODE_ENV", undefined],
    ] as const;

    const bucketVariables = [
        ["S3_BUCKET", "uploads"],
        ["S3_ENDPOINT", "https://s3.example.com"],
        ["S3_REGION", undefined],
        ["S3_ACCESS_KEY_ID", undefined],
        ["S3_SECRET_ACCESS_KEY", undefined],
    ] as const;

    const history = [
        ["Fix invoice totals rounding", "3 hours ago", "9a41c07"],
        ["Add customer search", "yesterday", "c27e5d2"],
    ] as const;

    const levelBars = {
        success: "bg-success",
        other: "bg-info",
        warning: "bg-warning",
    };

    const logs = [
        ["12:04:51.204", "web-1", "other", "GET /invoices 200 14ms"],
        [
            "12:04:52.031",
            "web-2",
            "other",
            "GET /invoices/381 200 9ms",
        ],
        [
            "12:04:52.488",
            "web-1",
            "other",
            "POST /invoices/export 202 31ms",
        ],
        [
            "12:04:53.112",
            "worker-1",
            "warning",
            "export 381: retrying S3 upload",
        ],
        [
            "12:04:55.907",
            "worker-1",
            "success",
            "export 381 done in 2.4s",
        ],
        [
            "12:04:58.640",
            "web-2",
            "other",
            "GET /invoices?page=2 200 11ms",
        ],
        [
            "12:05:01.015",
            "web-1",
            "other",
            "GET /invoices/382 200 8ms",
        ],
    ] as const;

    const domains = [
        ["shop.example.com", "Port 3000"],
        ["storefront-7f3a.clowder.run", "Port 3000"],
    ];

    const sandboxDetails = [
        ["Image", "debian:stable-slim"],
        ["Cluster", "production"],
        ["Machine", "Any"],
        ["Runtime", "kata"],
    ] as const;

    const noop = () => {};

    const terminalLines = [
        "/app # node --version",
        "v24.11.0",
        "/app # ls",
        "dist  node_modules  package.json  public",
        "/app # pnpm db:migrate",
        "Applying 20261217_invoice_exports... done",
        "/app # █",
    ];
</script>

<!-- The canvas panel's Frame: its icon and name, Railway's tabs, then the active tab's FramePanel. -->
{#snippet panel(
    name: string,
    bucket: boolean,
    tabs: string[],
    active: string,
    layout: "padded" | "bleed" | "split",
    content: Snippet,
)}
    <div
        class="absolute top-10 left-10 sm:top-14 sm:left-14 flex h-[600px] w-[600px] origin-top-left scale-[0.58] sm:w-[760px] sm:scale-[0.72] flex-col overflow-hidden rounded-tl-xl border-t border-l bg-background shadow-md/10"
        inert
    >
        <Frame class="min-h-0 flex-1 rounded-[inherit]">
            <header class="flex items-center gap-4 px-8 pt-8 pb-4">
                {#if bucket}
                    <BucketIcon class="size-8 shrink-0" />
                {:else}
                    <Box class="size-8 shrink-0" weight="regular" />
                {/if}
                <h2
                    class="min-w-0 flex-1 truncate text-2xl font-semibold"
                >
                    {name}
                </h2>
            </header>
            <div class="flex shrink-0 gap-8 overflow-hidden px-8">
                {#each tabs as tab (tab)}
                    <span
                        class={[
                            "relative shrink-0 pb-3 text-base",
                            tab === active
                                ? "text-foreground after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-foreground"
                                : "text-muted-foreground",
                        ]}
                    >
                        {tab}
                    </span>
                {/each}
            </div>
            <FramePanel
                class={[
                    "min-h-0 flex-1 overflow-hidden bg-card p-0",
                    layout === "padded" && "px-8 py-8",
                    layout === "split" &&
                        "rounded-none border-0 bg-transparent shadow-none before:hidden",
                ]}
            >
                {@render content()}
            </FramePanel>
        </Frame>
    </div>
{/snippet}

{#snippet card(
    title: string,
    href: string,
    plate: Snippet,
    copy: string,
    wide = false,
)}
    <!-- Skipped until scrolled near: together they are most of the page to lay out. -->
    <article
        class={[
            "[contain-intrinsic-size:auto_30rem] [content-visibility:auto]",
            wide && "lg:col-span-2",
        ]}
    >
        <Frame
            class={["h-full", wide && "lg:flex-row lg:items-center"]}
        >
            <FramePanel
                class={[
                    "isolate h-80 overflow-hidden p-0",
                    wide && "lg:w-1/2",
                ]}
            >
                <dither-field pattern="corner"></dither-field>
                {@render plate()}
            </FramePanel>
            <div class="px-6 pt-5 pb-6">
                <h3 class="text-lg font-semibold">
                    <a
                        {href}
                        class="group inline-flex items-center gap-2 hover:underline"
                    >
                        {title}
                        <ArrowRight
                            class="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                        />
                    </a>
                </h3>
                <p
                    class="mt-2 max-w-md leading-7 text-muted-foreground"
                >
                    {copy}
                </p>
            </div>
        </Frame>
    </article>
{/snippet}

<!-- canvas-deployments.svelte: the meta line and live deployment, then the history. -->
{#snippet deployments()}
    <div class="flex h-full min-h-0 flex-col gap-1">
        <FramePanel class="min-h-0 divide-y bg-card p-0">
            <div class="flex items-center gap-4 px-4 py-3 text-sm">
                <span class="flex min-w-0 items-center gap-2">
                    <Globe
                        class="size-4 shrink-0 text-success-foreground"
                    />
                    <span class="truncate">shop.example.com</span>
                </span>
                <span
                    class="ml-auto flex shrink-0 items-center gap-6 text-muted-foreground"
                >
                    <span class="flex items-center gap-2">
                        <Server class="size-4" />
                        production
                    </span>
                    <span class="flex items-center gap-2">
                        <Layers class="size-4" />
                        2 Containers
                    </span>
                </span>
            </div>
            <section>
                <div
                    class="relative flex items-center gap-3 px-4 py-3"
                >
                    {@render deploymentRow(
                        "Add invoice export",
                        "2 minutes ago",
                        "3f9c2e1",
                        true,
                    )}
                </div>
                <div
                    class="flex w-full items-center gap-3 pt-0.5 pr-4 pb-3 pl-[68px] text-left text-sm text-success-foreground"
                >
                    <CircleCheck class="size-4 shrink-0" />
                    <span class="min-w-0 flex-1 truncate">
                        Deployment successful
                        <span
                            class="text-muted-foreground tabular-nums"
                        >
                            48s
                        </span>
                    </span>
                    <ChevronDown
                        class="size-4 shrink-0 text-foreground"
                    />
                </div>
            </section>
        </FramePanel>
        <FramePanel
            class="flex min-h-40 flex-1 flex-col overflow-hidden bg-card p-0"
        >
            <div
                class="flex w-full items-center gap-2 px-4 py-3 text-left text-sm font-medium"
            >
                <ChevronDown class="size-4" />
                History
                <span
                    class="ml-auto text-xs font-normal text-muted-foreground tabular-nums"
                >
                    14
                </span>
            </div>
            <ul class="min-h-0 flex-1 divide-y border-t">
                {#each history as [message, ago, sha] (sha)}
                    <li
                        class="relative flex items-center gap-3 px-4 py-3"
                    >
                        {@render deploymentRow(
                            message,
                            ago,
                            sha,
                            false,
                        )}
                    </li>
                {/each}
            </ul>
        </FramePanel>
    </div>
{/snippet}

{#snippet deploymentRow(
    message: string,
    ago: string,
    sha: string,
    live: boolean,
)}
    <span
        class="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted"
    >
        <Box class="size-5 text-muted-foreground" weight="regular" />
    </span>
    <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-medium">{message}</p>
        <p class="truncate text-xs text-muted-foreground">
            {ago} via GitHub ·
            <span class="font-mono">{sha}</span>
        </p>
    </div>
    <Badge
        variant={live ? "success" : "secondary"}
        class={!live && "text-muted-foreground"}
    >
        {live ? "Active" : "Removed"}
    </Badge>
    <span
        class="flex size-8 items-center justify-center rounded-md text-foreground"
    >
        <EllipsisVertical class="size-4" />
    </span>
{/snippet}

<!-- canvas-variables.svelte: references revealed, the rest masked. -->
{#snippet serviceVariables()}
    <div class="space-y-4">
        <VariableHeader
            count={variables.length}
            search={null}
            onsearch={noop}
        >
            <Button size="sm" variant="ghost">
                <Braces class="size-4" />
                Raw Editor
            </Button>
            <Button size="sm" variant="outline">
                <Plus class="size-4" />
                New Variable
            </Button>
        </VariableHeader>
        <div class="border-t"></div>
        <ul>
            {#each variables as [key, value] (key)}
                <VariableRow name={key}>
                    {#snippet icon()}
                        {#if value}
                            <Link2
                                class="size-4 text-muted-foreground"
                            />
                        {:else}
                            <Braces
                                class="size-4 text-muted-foreground"
                            />
                        {/if}
                    {/snippet}
                    <VariableValue
                        name={key}
                        {value}
                        visible={value !== undefined}
                        ontoggle={noop}
                        oncopy={noop}
                    />
                    {#snippet menu()}
                        {@render rowMenu()}
                    {/snippet}
                </VariableRow>
            {/each}
        </ul>
    </div>
{/snippet}

<!-- canvas-bucket-variables.svelte: the bucket's S3 credentials. -->
{#snippet bucketKeys()}
    <div class="space-y-4">
        <VariableHeader
            count={bucketVariables.length}
            search={null}
            onsearch={noop}
        />
        <div class="border-t"></div>
        <ul>
            {#each bucketVariables as [key, value] (key)}
                <VariableRow name={key}>
                    {#snippet icon()}
                        <Braces
                            class="size-4 text-muted-foreground"
                        />
                    {/snippet}
                    <VariableValue
                        name={key}
                        {value}
                        visible={value !== undefined}
                        ontoggle={noop}
                        oncopy={noop}
                    />
                    {#snippet menu()}
                        {@render rowMenu()}
                    {/snippet}
                </VariableRow>
            {/each}
        </ul>
    </div>
{/snippet}

{#snippet rowMenu()}
    <span
        class="flex size-8 items-center justify-center rounded-md text-muted-foreground"
    >
        <EllipsisVertical class="size-4" />
    </span>
{/snippet}

<!-- settings-networking.svelte: public domains, then the private hostname. -->
{#snippet networking()}
    <div class="space-y-8 px-8 py-8">
        <div>
            <SettingsTitle
                text="Public Networking"
                description="Access your application over HTTP with the following domains."
            />
            <div class="mt-3 space-y-2">
                {#each domains as [host, port] (host)}
                    <div
                        class="flex items-center gap-4 rounded-md border px-4 py-3"
                    >
                        <Globe
                            class="size-5 shrink-0 text-muted-foreground"
                        />
                        <div class="min-w-0 flex-1">
                            <p class="truncate">{host}</p>
                            <p
                                class="mt-0.5 flex items-center gap-1 truncate text-xs text-muted-foreground"
                            >
                                <ArrowRight class="size-3 shrink-0" />
                                {port}
                            </p>
                        </div>
                        <div class="flex shrink-0 items-center">
                            <Button
                                size="icon-sm"
                                variant="ghost"
                                aria-label="Copy {host}"
                            >
                                <Copy class="size-4" />
                            </Button>
                            <Button
                                size="icon-sm"
                                variant="ghost"
                                aria-label="Edit {host}"
                            >
                                <Pencil class="size-4" />
                            </Button>
                            <Button
                                size="icon-sm"
                                variant="ghost"
                                aria-label="Remove {host}"
                            >
                                <Trash2 class="size-4" />
                            </Button>
                        </div>
                    </div>
                {/each}
            </div>
        </div>
        <div>
            <SettingsTitle
                text="Private Networking"
                description="Communicate with this service from anywhere in the cluster."
            />
            <div
                class="mt-3 flex items-center gap-4 rounded-md border px-4 py-3"
            >
                <CircleCheck
                    class="size-5 shrink-0 text-success-foreground"
                />
                <div class="min-w-0 flex-1">
                    <p class="truncate">storefront.internal</p>
                    <p
                        class="mt-0.5 truncate text-xs text-muted-foreground"
                    >
                        Ready to talk privately
                    </p>
                </div>
            </div>
        </div>
    </div>
{/snippet}

<!-- settings-sandbox.svelte: the SSH command, then what the sandbox runs on. -->
{#snippet sandboxSettings()}
    <div class="space-y-8">
        <div>
            <SettingsTitle
                text="SSH"
                description="Log in with the key or password you chose."
            />
            <div class="mt-4">
                <ConnectionField
                    label="Command"
                    value="ssh -p 30412 root@192.0.2.10"
                />
            </div>
        </div>
        <dl class="divide-y rounded-md border text-sm">
            {#each sandboxDetails as [term, value] (term)}
                <div
                    class="flex items-center justify-between gap-4 px-4 py-3"
                >
                    <dt class="shrink-0 text-muted-foreground">
                        {term}
                    </dt>
                    <dd class="min-w-0 truncate font-mono">
                        {value}
                    </dd>
                </div>
            {/each}
        </dl>
    </div>
{/snippet}

<!-- canvas-resource-logs.svelte and canvas-log-table.svelte: the filter row, then the table. -->
{#snippet logTable()}
    <div class="flex h-full min-h-0 flex-col">
        <div
            class="flex shrink-0 items-center gap-2 border-b px-6 py-3"
        >
            <div class="relative min-w-0 flex-1">
                <Search
                    class="pointer-events-none absolute top-1/2 left-3 z-10 size-4 -translate-y-1/2 text-muted-foreground"
                />
                <Input
                    type="search"
                    class="[&_input]:pr-9 [&_input]:pl-9"
                    aria-label="Filter logs"
                    placeholder="Filter and search logs"
                />
                <Kbd
                    class="absolute top-1/2 right-2 z-10 -translate-y-1/2"
                >
                    /
                </Kbd>
            </div>
            <Button
                variant="outline"
                size="icon"
                aria-label="Hide health checks"
            >
                <Heartbeat class="size-4" />
            </Button>
            <Button
                variant="outline"
                size="icon"
                aria-label="Download logs"
            >
                <Download class="size-4" />
            </Button>
        </div>
        <div
            class="flex shrink-0 items-center border-b py-2 pr-2 text-xs font-medium"
        >
            <div class="log-columns min-w-0 flex-1 pl-6">
                <div>Time</div>
                <div>Source</div>
                <div>Data</div>
            </div>
            <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Wrap log lines"
            >
                <WrapText class="size-3.5" />
            </Button>
        </div>
        {#each logs as [time, source, level, message] (time)}
            <div
                class="log-columns relative py-1 pr-3 pl-6 font-mono text-xs leading-[18px]"
            >
                <span
                    class="absolute inset-y-0 left-3 w-0.5 {levelBars[
                        level
                    ]}"
                ></span>
                <time
                    class="whitespace-nowrap text-muted-foreground tabular-nums"
                >
                    {time}
                </time>
                <span class="truncate text-muted-foreground">
                    {source}
                </span>
                <span class="truncate">{message}</span>
            </div>
        {/each}
    </div>
{/snippet}

<!-- canvas-terminal.svelte: xterm on the card colour, in Maple Mono at 13px. -->
{#snippet terminal()}
    <div
        class="h-full bg-card p-4 font-mono text-[13px] leading-[1.2] text-foreground"
    >
        <!-- One element per line, so formatting the markup can't reflow them. -->
        {#each terminalLines as line, index (index)}
            <p class="whitespace-pre">{line}</p>
        {/each}
    </div>
{/snippet}

{#snippet terminalPlate()}
    {@render panel(
        "storefront",
        false,
        serviceTabs,
        "Terminal",
        "bleed",
        terminal,
    )}
{/snippet}

{#snippet buildsPlate()}
    {@render panel(
        "storefront",
        false,
        serviceTabs,
        "Deployments",
        "split",
        deployments,
    )}
{/snippet}

{#snippet variablesPlate()}
    {@render panel(
        "storefront",
        false,
        serviceTabs,
        "Variables",
        "padded",
        serviceVariables,
    )}
{/snippet}

{#snippet networkingPlate()}
    {@render panel(
        "storefront",
        false,
        serviceTabs,
        "Settings",
        "bleed",
        networking,
    )}
{/snippet}

{#snippet logsPlate()}
    {@render panel(
        "storefront",
        false,
        serviceTabs,
        "Logs",
        "bleed",
        logTable,
    )}
{/snippet}

{#snippet bucketPlate()}
    {@render panel(
        "uploads",
        true,
        ["Files", "Variables", "Settings"],
        "Variables",
        "padded",
        bucketKeys,
    )}
{/snippet}

{#snippet sandboxPlate()}
    {@render panel(
        "agent-box",
        false,
        ["Deployments", "Terminal", "Settings"],
        "Settings",
        "padded",
        sandboxSettings,
    )}
{/snippet}

<!-- The web app's root layout icon defaults (apps/web/src/routes/+layout.svelte). -->
<IconContext
    values={{ weight: "bold", size: 24, "aria-hidden": "true" }}
>
    <div class="grid gap-3 lg:grid-cols-2">
        {@render card(
            "Push, and it builds.",
            "/docs/deploy/builds",
            buildsPlate,
            "Connect GitHub, Forgejo or any Git server. Your Dockerfile builds on your own cluster and the image goes straight to each machine, with no registry to run.",
        )}
        {@render card(
            "Services that find each other.",
            "/docs/deploy/templates",
            variablesPlate,
            "Start from PostgreSQL, Redis and other templates with passwords generated. Reference another service's variables and Clowder fills them in on deploy.",
        )}
        {@render card(
            "Domains with HTTPS.",
            "/docs/deploy/networking",
            networkingPlate,
            "Every service gets a free cluster domain, or bring your own. Caddy on each machine issues the certificates.",
        )}
        {@render card(
            "Logs from every container.",
            "/docs/deploy/logs-and-terminal",
            logsPlate,
            "Stream every replica's logs live, search back through their history and hide the health checks.",
        )}
        {@render card(
            "A shell in any container.",
            "/docs/deploy/logs-and-terminal",
            terminalPlate,
            "Open a terminal from the browser into any running container, on whichever machine it landed.",
        )}
        {@render card(
            "Buckets on any S3.",
            "/docs/deploy/buckets",
            bucketPlate,
            "Run RustFS on your cluster or connect Cloudflare R2 or any S3 provider. Each bucket gets its own key.",
        )}
        {@render card(
            "Sandboxes you can SSH into.",
            "/docs/deploy/sandboxes",
            sandboxPlate,
            "Start a Debian or Ubuntu container for experiments, dev environments or AI agents, and log in as root with your own key. For more isolation, run it in a microVM with a runtime such as Kata Containers.",
            true,
        )}
    </div>
</IconContext>

<style>
    /* canvas-log-table.svelte's columns: time, source, then the message. */
    .log-columns {
        display: grid;
        grid-template-columns: 12ch 9ch minmax(0, 1fr);
        column-gap: 1rem;
    }
</style>
