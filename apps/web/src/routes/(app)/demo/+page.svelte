<script lang="ts">
    // Design playground for build logs: hardcoded sample data, nothing here talks to the API.
    import StepNode from "$lib/components/deployments/step-node.svelte";
    import { Badge } from "$lib/components/ui/badge";
    import { Button } from "$lib/components/ui/button";
    import {
        Progress,
        ProgressIndicator,
        ProgressTrack,
    } from "$lib/components/ui/progress";
    import { Spinner } from "$lib/components/ui/spinner";
    import CaretRight from "phosphor-svelte/lib/CaretRightIcon";
    import Lightning from "phosphor-svelte/lib/LightningIcon";
    import Replay from "phosphor-svelte/lib/ArrowCounterClockwiseIcon";

    type State = "done" | "cached" | "active" | "error" | "pending";

    type BuildStep = {
        stage: string;
        index: number;
        total: number;
        command: string;
        /** Full image reference, shown on hover when the command shortens it. */
        ref?: string;
        start: number;
        seconds: number;
        cached?: boolean;
        output?: string[];
    };

    // Seconds since the deployment started, like the real timeline.
    const steps: BuildStep[] = [
        {
            stage: "build",
            index: 1,
            total: 7,
            command: "FROM node:26-slim",
            ref: "docker.io/library/node:26-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818",
            start: 2,
            seconds: 5.7,
        },
        {
            stage: "stage-1",
            index: 1,
            total: 3,
            command: "FROM caddy:2-alpine",
            ref: "docker.io/library/caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0",
            start: 2,
            seconds: 3.2,
        },
        {
            stage: "build",
            index: 2,
            total: 7,
            command: "RUN npm install -g pnpm@12.16.1",
            start: 7.7,
            seconds: 3.5,
        },
        {
            stage: "build",
            index: 3,
            total: 7,
            command: "WORKDIR /app",
            start: 11.2,
            seconds: 0.1,
            cached: true,
        },
        {
            stage: "build",
            index: 4,
            total: 7,
            command:
                "COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./",
            start: 11.3,
            seconds: 0.2,
        },
        {
            stage: "build",
            index: 5,
            total: 7,
            command: "RUN pnpm install --frozen-lockfile",
            start: 11.5,
            seconds: 3,
            output: [
                "Lockfile is up to date, resolution step is skipped",
                "Packages: +318",
                "Progress: resolved 318, reused 318, downloaded 0, added 318, done",
                "Done in 2.8s using pnpm v12.16.1",
            ],
        },
        {
            stage: "build",
            index: 6,
            total: 7,
            command: "COPY . .",
            start: 14.5,
            seconds: 0.4,
        },
        {
            stage: "build",
            index: 7,
            total: 7,
            command: "RUN pnpm build",
            start: 14.9,
            seconds: 6.8,
            output: [
                "> facelift@0.4.0 build /app",
                "> vite build",
                "vite v7.2.0 building for production...",
                "transforming...",
                "✓ 412 modules transformed.",
                "rendering chunks...",
                "computing gzip size...",
                "dist/index.html                   0.46 kB │ gzip:  0.30 kB",
                "dist/assets/index-B9x2kQ.css     18.21 kB │ gzip:  4.12 kB",
                "dist/assets/index-Dk3fJ1.js     142.87 kB │ gzip: 46.05 kB",
                "✓ built in 3.94s",
            ],
        },
        {
            stage: "stage-1",
            index: 2,
            total: 3,
            command: "COPY --from=build /app/dist /srv",
            start: 21.7,
            seconds: 0.1,
        },
        {
            stage: "stage-1",
            index: 3,
            total: 3,
            command: "COPY Caddyfile /etc/caddy/Caddyfile",
            start: 21.8,
            seconds: 0.1,
            cached: true,
        },
    ];

    const stages = [...new Set(steps.map((step) => step.stage))];

    const buildStart = 2;

    const buildEnd = 21.9;

    const phases = [
        { name: "Queued", detail: "", start: 0, end: 0.4 },
        {
            name: "Source",
            detail: '7a55141 · "fix header spacing"',
            start: 0.4,
            end: 2,
        },
        {
            name: "Build",
            detail: "facelift on Builder-bru",
            start: buildStart,
            end: buildEnd,
        },
        {
            name: "Push",
            detail: "→ 3 machines",
            start: 21.9,
            end: 23.4,
        },
        {
            name: "Deploy",
            detail: "web-1, web-2, web-3",
            start: 23.4,
            end: 25.6,
        },
    ];

    const end = phases.at(-1)!.end;

    const failingOutput = [
        "> facelift@0.4.0 build /app",
        "> vite build",
        "vite v7.2.0 building for production...",
        "✗ Build failed in 1.12s",
        "error during build:",
        "src/routes/+page.svelte:12:5 'Buton' is not defined",
        "  11 │   <h1>Settings</h1>",
        "  12 │   <Buton>Save</Buton>",
        "     │    ^^^^^",
        "  13 │ </main>",
        " ELIFECYCLE  Command failed with exit code 1.",
    ];

    // The live example replays the whole deployment, then holds the result for a few seconds.
    let startedAt = $state(performance.now());

    let now = $state(performance.now());

    $effect(() => {
        const timer = setInterval(() => {
            now = performance.now();

            if ((now - startedAt) / 1000 > end + 5) startedAt = now;
        }, 100);

        return () => clearInterval(timer);
    });

    const t = $derived(Math.min(end, (now - startedAt) / 1000));

    function stateAt(step: BuildStep, at: number): State {
        if (at < step.start) return "pending";

        if (at < step.start + step.seconds) return "active";

        return step.cached ? "cached" : "done";
    }

    function phaseState(
        start: number,
        finish: number,
        at: number,
    ): State {
        if (at < start) return "pending";

        return at < finish ? "active" : "done";
    }

    function offset(seconds: number) {
        return new Date(Math.max(0, seconds) * 1000)
            .toISOString()
            .slice(14, 19);
    }

    function duration(seconds: number) {
        return seconds < 60
            ? `${seconds.toFixed(1)}s`
            : `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
    }

    // The tail of a running step's output, as much as it would have printed by now.
    function printed(step: BuildStep, at: number) {
        const lines = step.output ?? [];
        const share = Math.min(1, (at - step.start) / step.seconds);

        return lines.slice(0, Math.ceil(lines.length * share));
    }

    const doneCount = $derived(
        steps.filter(
            (step) =>
                stateAt(step, t) !== "pending" &&
                stateAt(step, t) !== "active",
        ).length,
    );

    const ticks = [0, 5, 10, 15, 20];

    const span = buildEnd - buildStart;
</script>

<svelte:head><title>Build log demo / Clowder</title></svelte:head>

{#snippet node(state: State)}
    <span class="flex h-5 items-center justify-center">
        {#if state === "cached"}
            <Lightning
                class="size-3.5 text-warning-foreground"
                weight="fill"
                aria-label="Cached"
            />
        {:else if state === "pending"}
            <span
                class="size-1.5 rounded-full bg-muted-foreground/40"
                aria-label="Pending"
            ></span>
        {:else}
            <StepNode {state} />
        {/if}
    </span>
{/snippet}

{#snippet seconds(
    state: State,
    value: number,
    at: number,
    start: number,
)}
    <span class="text-right text-muted-foreground tabular-nums">
        {#if state === "cached"}
            cached
        {:else if state === "active"}
            {duration(at - start)}
        {:else if state !== "pending"}
            {duration(value)}
        {/if}
    </span>
{/snippet}

{#snippet command(step: BuildStep, state: State)}
    <span
        class="min-w-0 truncate {state === 'pending' ||
        state === 'cached'
            ? 'text-muted-foreground'
            : ''}"
        title={step.ref ?? step.command}
    >
        {step.command}{#if step.ref}<span
                class="ml-1.5 text-muted-foreground/60"
            >
                @{step.ref.split(":").at(-1)?.slice(0, 6)}…
            </span>{/if}
    </span>
{/snippet}

{#snippet panel(title: string)}
    <div
        class="flex items-center gap-2 border-b px-6 py-3 text-sm text-muted-foreground"
    >
        {title}
    </div>
{/snippet}

<div
    class="mx-auto w-full max-w-4xl space-y-10 px-4 pt-6 pb-16 sm:pt-8"
>
    <h1 class="text-2xl font-semibold">Build logs</h1>

    <!-- 1. The current flat list, with aligned columns, short digests and cached steps. -->
    <section class="space-y-3">
        <h2 class="text-lg font-medium">Aligned columns</h2>
        <div class="overflow-hidden rounded-xl border bg-card">
            <ol class="p-6 font-mono text-[13px] leading-6">
                {#each steps.toSorted((a, b) => a.start + a.seconds - (b.start + b.seconds)) as step (step.stage + step.index)}
                    {@const state = stateAt(step, 18)}
                    <li
                        class="grid grid-cols-[5ch_1rem_7ch_4ch_minmax(0,1fr)_7ch] gap-x-3"
                    >
                        <time
                            class="text-muted-foreground tabular-nums"
                        >
                            {state === "pending"
                                ? ""
                                : offset(step.start)}
                        </time>
                        {@render node(state)}
                        <span class="text-muted-foreground">
                            {step.stage}
                        </span>
                        <span
                            class="text-muted-foreground tabular-nums"
                        >
                            {step.index}/{step.total}
                        </span>
                        {@render command(step, state)}
                        {@render seconds(
                            state,
                            step.seconds,
                            18,
                            step.start,
                        )}
                    </li>
                {/each}
            </ol>
        </div>
    </section>

    <!-- 2. Phases, a tree per Dockerfile stage and a live tail of the running step. -->
    <section class="space-y-3">
        <div class="flex items-center gap-3">
            <h2 class="text-lg font-medium">Phases and stages</h2>
            <Button
                variant="ghost"
                size="icon-sm"
                class="ml-auto"
                aria-label="Replay"
                onclick={() => (startedAt = now = performance.now())}
            >
                <Replay class="size-4" aria-hidden="true" />
            </Button>
        </div>
        <div class="overflow-hidden rounded-xl border bg-card">
            <div class="flex items-center gap-3 border-b px-6 py-3">
                <span class="font-semibold">facelift</span>
                <span class="font-mono text-sm text-muted-foreground">
                    / 62001a8e
                </span>
                <span role="status">
                    {#if t < end}
                        <Badge variant="warning">
                            <Spinner aria-hidden="true" />
                            {#if t >= buildStart && t < buildEnd}
                                Building · {doneCount}/{steps.length} ·
                                {Math.floor(t)}s
                            {:else}
                                {phases.find((phase) => t < phase.end)
                                    ?.name} · {Math.floor(t)}s
                            {/if}
                        </Badge>
                    {:else}
                        <Badge variant="success">
                            Ready · {duration(end)}
                        </Badge>
                    {/if}
                </span>
            </div>
            <div
                class="h-[28rem] overflow-auto p-6 font-mono text-[13px] leading-6"
            >
                {#each phases as phase (phase.name)}
                    {@const state = phaseState(
                        phase.start,
                        phase.end,
                        t,
                    )}
                    <div
                        class="grid grid-cols-[1rem_7ch_minmax(0,1fr)_auto] gap-x-3"
                    >
                        {@render node(state)}
                        <span
                            class:text-muted-foreground={state ===
                                "pending"}
                        >
                            {phase.name}
                        </span>
                        <span
                            class="min-w-0 truncate text-muted-foreground"
                        >
                            {phase.detail}
                        </span>
                        <span class="flex items-center gap-3">
                            {#if phase.name === "Build" && state === "active"}
                                <Progress
                                    value={doneCount}
                                    max={steps.length}
                                    aria-label="Build steps"
                                    class="w-24"
                                >
                                    <ProgressTrack class="h-1">
                                        <ProgressIndicator
                                            class="bg-info-foreground"
                                        />
                                    </ProgressTrack>
                                </Progress>
                            {/if}
                            {@render seconds(
                                state,
                                phase.end - phase.start,
                                t,
                                phase.start,
                            )}
                        </span>
                    </div>

                    {#if phase.name === "Build" && state !== "pending"}
                        <div class="ml-[0.45rem] border-l pl-5">
                            {#each stages as stage (stage)}
                                <p
                                    class="mt-1 text-xs text-muted-foreground uppercase tracking-wide"
                                >
                                    {stage}
                                </p>
                                {#each steps.filter((step) => step.stage === stage) as step (step.index)}
                                    {@const stepState = stateAt(
                                        step,
                                        t,
                                    )}
                                    <div
                                        class="grid grid-cols-[1rem_2ch_minmax(0,1fr)_7ch] gap-x-3"
                                    >
                                        {@render node(stepState)}
                                        <span
                                            class="text-right text-muted-foreground tabular-nums"
                                        >
                                            {step.index}
                                        </span>
                                        {@render command(
                                            step,
                                            stepState,
                                        )}
                                        {@render seconds(
                                            stepState,
                                            step.seconds,
                                            t,
                                            step.start,
                                        )}
                                    </div>
                                    {#if stepState === "active" && step.output}
                                        <div
                                            class="my-1 ml-[3.4rem] border-l border-info-foreground/40 pl-3 text-muted-foreground"
                                        >
                                            {#each printed(step, t).slice(-4) as line, lineIndex (lineIndex)}
                                                <p class="truncate">
                                                    {line}
                                                </p>
                                            {/each}
                                        </div>
                                    {:else if stepState === "done" && step.output}
                                        <details
                                            class="ml-[3.4rem] text-muted-foreground"
                                        >
                                            <summary
                                                class="flex cursor-pointer list-none items-center gap-1 text-xs hover:text-foreground [&::-webkit-details-marker]:hidden"
                                            >
                                                <CaretRight
                                                    class="size-3 transition-transform [[open]>summary>&]:rotate-90"
                                                    aria-hidden="true"
                                                />
                                                {step.output.length} lines
                                            </summary>
                                            <div
                                                class="border-l pl-3"
                                            >
                                                {#each step.output as line, lineIndex (lineIndex)}
                                                    <p
                                                        class="whitespace-pre"
                                                    >
                                                        {line}
                                                    </p>
                                                {/each}
                                            </div>
                                        </details>
                                    {/if}
                                {/each}
                            {/each}
                        </div>
                    {/if}
                {/each}

                {#if t >= end}
                    <div class="mt-3 border-t pt-3">
                        <p class="text-success-foreground">
                            Built clowder.internal/facelift/web in {duration(
                                buildEnd - buildStart,
                            )}
                        </p>
                        <p class="text-muted-foreground">
                            {steps.length} steps · {steps.filter(
                                (step) => step.cached,
                            ).length} cached · 142 MB · pushed to 3 machines
                        </p>
                    </div>
                {/if}
            </div>
        </div>
    </section>

    <!-- 3. Where the time went, and which stages ran side by side. -->
    <section class="space-y-3">
        <h2 class="text-lg font-medium">Waterfall</h2>
        <div
            class="overflow-hidden rounded-xl border bg-card p-6 font-mono text-[13px] leading-6"
        >
            <div class="grid grid-cols-[18rem_minmax(0,1fr)] gap-x-4">
                <span></span>
                <div
                    class="relative h-6 text-xs text-muted-foreground"
                >
                    {#each ticks as tick (tick)}
                        <span
                            class="absolute -translate-x-1/2 tabular-nums"
                            style:left="{(tick / span) * 100}%"
                        >
                            {tick}s
                        </span>
                    {/each}
                </div>
                {#each steps as step (step.stage + step.index)}
                    <span class="truncate" title={step.command}>
                        <span class="text-muted-foreground">
                            {step.stage}
                            {step.index}
                        </span>
                        {step.command}
                    </span>
                    <div class="relative flex items-center">
                        {#each ticks as tick (tick)}
                            <span
                                class="absolute inset-y-0 border-l border-border/50"
                                style:left="{(tick / span) * 100}%"
                            ></span>
                        {/each}
                        {#if step.cached}
                            <span
                                class="absolute flex items-center gap-1 text-xs text-warning-foreground"
                                style:left="{((step.start -
                                    buildStart) /
                                    span) *
                                    100}%"
                            >
                                <Lightning
                                    class="size-3"
                                    weight="fill"
                                    aria-hidden="true"
                                />
                                cached
                            </span>
                        {:else}
                            <span
                                class="absolute h-2.5 min-w-1 rounded-sm {step.stage ===
                                'build'
                                    ? 'bg-info-foreground'
                                    : 'bg-success-foreground'}"
                                style:left="{((step.start -
                                    buildStart) /
                                    span) *
                                    100}%"
                                style:width="{(step.seconds / span) *
                                    100}%"
                                title={duration(step.seconds)}
                            ></span>
                        {/if}
                    </div>
                {/each}
            </div>
        </div>
    </section>

    <!-- 4. The failed step opens on its own, with the error first. -->
    <section class="space-y-3">
        <h2 class="text-lg font-medium">Failure</h2>
        <div
            class="overflow-hidden rounded-xl border bg-card p-6 font-mono text-[13px] leading-6"
        >
            <div
                class="grid grid-cols-[1rem_7ch_minmax(0,1fr)_auto] gap-x-3"
            >
                {@render node("error")}
                <span class="text-destructive-foreground">Build</span>
                <span class="text-muted-foreground">
                    failed at build 7/7
                </span>
                <span class="text-muted-foreground tabular-nums">
                    16.3s
                </span>
            </div>
            <div class="ml-[0.45rem] border-l pl-5">
                {#each steps
                    .filter((step) => step.stage === "build")
                    .slice(4) as step (step.index)}
                    {@const failed = step.index === 7}
                    <div
                        class="grid grid-cols-[1rem_2ch_minmax(0,1fr)_7ch] gap-x-3"
                    >
                        {@render node(failed ? "error" : "done")}
                        <span
                            class="text-right text-muted-foreground tabular-nums"
                        >
                            {step.index}
                        </span>
                        <span
                            class:text-destructive-foreground={failed}
                        >
                            {step.command}
                        </span>
                        <span
                            class="text-right text-muted-foreground tabular-nums"
                        >
                            {duration(failed ? 1.4 : step.seconds)}
                        </span>
                    </div>
                {/each}
                <div
                    class="my-1 ml-[3.4rem] rounded-md border border-destructive/30 bg-destructive/5 p-3"
                >
                    {#each failingOutput as line, lineIndex (lineIndex)}
                        <p
                            class="whitespace-pre {line.includes('│')
                                ? 'text-foreground'
                                : line.includes('error') ||
                                    line.includes('✗') ||
                                    line.includes('ELIFECYCLE')
                                  ? 'text-destructive-foreground'
                                  : 'text-muted-foreground'}"
                        >
                            {line}
                        </p>
                    {/each}
                    <div class="mt-3 flex gap-2 font-sans">
                        <Button variant="outline" size="sm">
                            Show all 214 lines
                        </Button>
                        <Button variant="outline" size="sm">
                            Copy error
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    </section>
</div>
