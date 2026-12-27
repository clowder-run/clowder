<script lang="ts">
    import "@xterm/xterm/css/xterm.css";
    import { client } from "$lib/api/orpc";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import type { Terminal } from "@xterm/xterm";
    import { onDestroy, onMount } from "svelte";

    let {
        projectId,
        resourceId,
        service,
    }: {
        projectId: string;
        resourceId: string;
        /** The compose service selected on the canvas; the first one when absent. */
        service: string | undefined;
    } = $props();

    let container = $state<HTMLDivElement>();

    let host = $state<HTMLDivElement>();

    let loading = $state(true);

    let session: string | undefined;

    // Unmounting the tab ends the shell.
    const controller = new AbortController();

    let resizes: ResizeObserver | undefined;

    let terminal: Terminal | undefined;

    onDestroy(() => {
        controller.abort();
        resizes?.disconnect();
        terminal?.dispose();
    });

    function send(input: { data?: string; size?: [number, number] }) {
        if (session)
            void client.terminal
                .send({ id: session, ...input })
                .catch(() => {});
    }

    onMount(() => {
        void start();
    });

    async function start() {
        const [{ Terminal: XtermTerminal }, { FitAddon }] =
            await Promise.all([
                import("@xterm/xterm"),
                import("@xterm/addon-fit"),
            ]);

        if (controller.signal.aborted || !host) return;

        loading = false;

        const style = container
            ? getComputedStyle(container)
            : undefined;

        const instance = new XtermTerminal({
            fontFamily: "Maple Mono, ui-monospace, monospace",
            fontSize: 13,
            cursorBlink: true,
            theme: style
                ? {
                      background: style.backgroundColor,
                      foreground: style.color,
                      cursor: style.color,
                  }
                : undefined,
        });

        terminal = instance;
        // A large paste goes in parts the API takes, split between characters.
        instance.onData((data) => {
            for (const part of data.match(/[\s\S]{1,32768}/gu) ?? [])
                send({ data: part });
        });
        instance.onResize(({ cols, rows }) =>
            send({ size: [cols, rows] }),
        );
        instance.open(host);

        const addon = new FitAddon();

        instance.loadAddon(addon);
        addon.fit();
        resizes = new ResizeObserver(() => addon.fit());

        if (container) resizes.observe(container);
        instance.focus();

        try {
            const events = await client.terminal.open(
                {
                    projectId,
                    resourceId,
                    service,
                    cols: instance.cols,
                    rows: instance.rows,
                },
                { signal: controller.signal },
            );

            for await (const event of events) {
                if (event.type === "output")
                    instance.write(event.data);
                else {
                    session = event.id;
                    // The panel may have resized while the shell was starting.
                    send({ size: [instance.cols, instance.rows] });
                }
            }

            instance.write("\r\n\x1b[2mSession ended.\x1b[0m\r\n");
        } catch (error) {
            if (!controller.signal.aborted)
                instance.write(
                    `\x1b[91m${error instanceof Error ? error.message : "The terminal disconnected."}\x1b[0m\r\n`,
                );
        } finally {
            session = undefined;
        }
    }
</script>

<div
    bind:this={container}
    class="relative h-full bg-card p-4 text-foreground"
>
    {#if loading}
        <div class="absolute inset-0 p-4">
            <Skeleton loading label="Loading terminal">
                <div class="space-y-2 font-mono text-xs">
                    <p>Connecting to terminal session…</p>
                    <p>Initializing shell environment</p>
                </div>
            </Skeleton>
        </div>
    {/if}
    <div bind:this={host} class="h-full"></div>
</div>
