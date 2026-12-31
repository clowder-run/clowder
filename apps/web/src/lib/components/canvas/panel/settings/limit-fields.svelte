<!-- CPU and memory limits of one service, container or sandbox; empty is no limit. -->
<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { Field } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";

    let {
        cpus,
        memory,
        kubernetes = false,
        disabled,
        save,
    }: {
        /** The limits as saved. */
        cpus: string;
        memory: string;
        /** Reads Kubernetes quantities, like 500m CPU and 512Mi, instead of Docker's. */
        kubernetes?: boolean;
        disabled: boolean;
        /** Resolves to whether it saved. */
        save: (cpus: string, memory: string) => Promise<boolean>;
    } = $props();

    const id = $props.id();

    // What each field holds while edited; it follows the saved value again once saved.
    let edits = $state<{ cpus?: string; memory?: string }>({});

    const nextCpus = $derived((edits.cpus ?? cpus).trim());

    const nextMemory = $derived((edits.memory ?? memory).trim());

    const format = $derived(
        kubernetes
            ? {
                  cpus: "(?=.*[1-9])\\d+(\\.\\d+)?m?",
                  cpusHint: "Cores, like 500m or 2",
                  memory: "[1-9]\\d*([KMGT]i|[kMGT])",
                  memoryHint: "A size, like 512Mi or 2Gi",
              }
            : {
                  cpus: "(?=.*[1-9])\\d+(\\.\\d+)?",
                  cpusHint: "Cores, like 0.5 or 2",
                  memory: "[1-9]\\d*[kKmMgG]",
                  memoryHint: "A size, like 512m or 2g",
              },
    );
</script>

<form
    class="mt-3 flex items-end gap-3"
    onsubmit={async (event) => {
        event.preventDefault();

        // A failed save keeps the edits, so nothing typed is lost.
        if (await save(nextCpus, nextMemory)) edits = {};
    }}
>
    <Field class="min-w-0 flex-1">
        <Label for="{id}-cpus">CPU</Label>
        <!-- A saved value in another format stays valid until it's changed. -->
        <Input
            id="{id}-cpus"
            class="font-mono"
            placeholder="No limit"
            pattern={nextCpus === cpus
                ? undefined
                : `\\s*(${format.cpus})?\\s*`}
            title={format.cpusHint}
            {disabled}
            bind:value={
                () => edits.cpus ?? cpus,
                (value) => (edits.cpus = value)
            }
        />
    </Field>
    <Field class="min-w-0 flex-1">
        <Label for="{id}-memory">Memory</Label>
        <Input
            id="{id}-memory"
            class="font-mono"
            placeholder="No limit"
            pattern={nextMemory === memory
                ? undefined
                : `\\s*(${format.memory})?\\s*`}
            title={format.memoryHint}
            {disabled}
            bind:value={
                () => edits.memory ?? memory,
                (value) => (edits.memory = value)
            }
        />
    </Field>
    <Button
        type="submit"
        variant="outline"
        disabled={disabled ||
            (nextCpus === cpus && nextMemory === memory)}
    >
        Save
    </Button>
</form>
