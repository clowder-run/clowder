<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import { Field } from "$lib/components/ui/field";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
        InputGroupTextarea,
    } from "$lib/components/ui/input-group";
    import { Label } from "$lib/components/ui/label";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";

    let {
        label,
        value,
        secret = false,
        hideTitle = false,
    }: {
        label: string;
        value: string;
        secret?: boolean;
        hideTitle?: boolean;
    } = $props();

    const id = $props.id();

    let revealed = $state(false);

    let copied = $state(false);

    let timer: ReturnType<typeof setTimeout> | undefined = undefined;

    const displayValue = $derived(
        secret && !revealed ? "••••••••••••" : value,
    );

    async function copy() {
        try {
            await navigator.clipboard.writeText(value);
        } catch {
            // Leave the value selectable without claiming a failed copy succeeded.
            return;
        }

        copied = true;

        if (timer !== undefined) clearTimeout(timer);
        timer = setTimeout(() => (copied = false), 1500);
    }

    function selectAll(event: Event) {
        if (
            event.currentTarget instanceof HTMLInputElement ||
            event.currentTarget instanceof HTMLTextAreaElement
        )
            event.currentTarget.select();
    }
</script>

<Field>
    <Label class={hideTitle ? "hidden" : ""} for={id}>{label}</Label>
    <InputGroup>
        <!-- An input drops newlines, so selecting and copying a script by hand would break it. -->
        {#if value.includes("\n")}
            <InputGroupTextarea
                {id}
                readonly
                value={displayValue}
                rows={4}
                class="font-mono text-xs [&_textarea]:max-h-32"
                onclick={selectAll}
            />
        {:else}
            <InputGroupInput
                {id}
                readonly
                value={displayValue}
                class="font-mono"
                onclick={selectAll}
            />
        {/if}
        <InputGroupAddon align="inline-end">
            {#if secret}
                <Button
                    variant="ghost"
                    size="sm"
                    onclick={() => (revealed = !revealed)}
                    aria-label={revealed
                        ? `Hide ${label}`
                        : `Show ${label}`}
                >
                    {revealed ? "Hide" : "Show"}
                </Button>
            {/if}
            <Button
                variant="ghost"
                size="icon-sm"
                onclick={copy}
                aria-label={`Copy ${label}`}
                title={`Copy ${label}`}
            >
                {#if copied}
                    <Check
                        class="text-success-foreground"
                        aria-hidden="true"
                    />
                {:else}
                    <Copy aria-hidden="true" />
                {/if}
            </Button>
        </InputGroupAddon>
    </InputGroup>
</Field>
