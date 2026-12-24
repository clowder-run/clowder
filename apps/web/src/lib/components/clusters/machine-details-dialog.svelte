<!-- What a machine is and how it's connected, for whoever has to log in to it. -->
<script lang="ts">
    import {
        Dialog,
        DialogContent,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import type {
        Machine,
        MachineInfo,
    } from "./cluster-machines-table.svelte";
    import OsLogo from "./os-logo.svelte";

    let {
        machine,
        info,
        onclose,
    }: {
        machine: Machine;
        info: MachineInfo | undefined;
        onclose: () => void;
    } = $props();

    const rows = $derived([
        { label: "Address", value: info?.publicIp, mono: true },
        { label: "Subnet", value: info?.subnet, mono: true },
        { label: "OS", value: info?.os },
        { label: "Architecture", value: info?.arch },
        { label: "Kernel", value: info?.kernel, mono: true },
        { label: "Uncloud", value: machine.daemonVersion },
        { label: "Docker", value: machine.dockerVersion },
        {
            label: "WireGuard peers",
            value: machine.wireGuard?.peers.length.toString(),
        },
    ]);
</script>

<Dialog
    bind:open={
        () => true,
        (open) => {
            if (!open) onclose();
        }
    }
>
    <DialogContent class="max-w-md">
        <DialogHeader>
            <DialogTitle class="flex items-center gap-2.5">
                <OsLogo os={info?.os ?? null} />
                {machine.name}
            </DialogTitle>
        </DialogHeader>
        <DialogPanel class="space-y-4">
            <dl class="divide-y text-sm">
                {#each rows as { label, value, mono } (label)}
                    {#if value}
                        <div
                            class="flex items-baseline justify-between gap-6 py-2.5"
                        >
                            <dt
                                class="shrink-0 text-muted-foreground"
                            >
                                {label}
                            </dt>
                            <dd
                                class={[
                                    "min-w-0 text-end wrap-anywhere",
                                    mono && "font-mono text-[13px]",
                                ]}
                            >
                                {value}
                            </dd>
                        </div>
                    {/if}
                {/each}
            </dl>
            {#if machine.connected}
                <p class="text-sm text-muted-foreground">
                    Clowder connects through this machine, so it can't
                    be removed from here.
                </p>
            {/if}
        </DialogPanel>
    </DialogContent>
</Dialog>
