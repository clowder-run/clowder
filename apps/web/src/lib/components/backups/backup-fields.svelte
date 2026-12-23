<!-- Where a backup goes, when it runs and how long it's kept, shared by the setup dialogs. -->
<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Switch } from "$lib/components/ui/switch";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import AddBucketDialog from "./add-bucket-dialog.svelte";
    import {
        type BackupBucket,
        type BackupSettings,
        keepLabel,
        weekdays,
    } from "./backup-settings";

    let {
        clusterId,
        buckets,
        settings = $bindable(),
        postgres,
        disabled,
    }: {
        clusterId: string;
        buckets: BackupBucket[];
        settings: BackupSettings;
        /** Shows point-in-time recovery, which only Postgres has. */
        postgres: boolean;
        disabled: boolean;
    } = $props();

    const uid = $props.id();

    let adding = $state(false);

    const usable = $derived(
        buckets.filter((bucket) => bucket.status !== "deleting"),
    );

    const intervals = [
        { value: "day", label: "Every day" },
        { value: "week", label: "Every week" },
    ];

    const days = weekdays.map((label, day) => ({
        value: String(day),
        label,
    }));

    const keepOptions = $derived(
        [...new Set([7, 14, 30, 90, 365, settings.keepDays])]
            .toSorted((a, b) => a - b)
            .map((value) => ({
                value: String(value),
                label: keepLabel(value),
            })),
    );

    const localZone =
        Intl.DateTimeFormat().resolvedOptions().timeZone;
</script>

{#snippet picker(
    id: string,
    value: string,
    items: { value: string; label: string }[],
    onchange: (value: string) => void,
)}
    <Select
        {value}
        {items}
        {disabled}
        onValueChange={(next) => next && onchange(next)}
    >
        <SelectTrigger {id}><SelectValue /></SelectTrigger>
        <SelectContent>
            {#each items as item (item.value)}
                <SelectItem value={item.value} label={item.label}>
                    {item.label}
                </SelectItem>
            {/each}
        </SelectContent>
    </Select>
{/snippet}

<Field>
    <div class="flex w-full items-center justify-between">
        <Label for="{uid}-bucket" required>Bucket</Label>
        <Button
            size="xs"
            variant="ghost"
            {disabled}
            onclick={() => (adding = true)}
        >
            <Plus aria-hidden="true" />
            Add bucket
        </Button>
    </div>
    {#if usable.length}
        {@render picker(
            `${uid}-bucket`,
            settings.bucketId,
            usable.map((bucket) => ({
                value: bucket.id,
                label: `${bucket.name} (${bucket.connection})`,
            })),
            (value) => (settings.bucketId = value),
        )}
    {:else}
        <p class="text-sm text-muted-foreground">
            This cluster has no backup bucket yet.
        </p>
    {/if}
</Field>
<div
    class={[
        "grid gap-4",
        settings.every === "week" ? "sm:grid-cols-3" : "grid-cols-2",
    ]}
>
    <Field>
        <Label for="{uid}-every">Runs</Label>
        {@render picker(
            `${uid}-every`,
            settings.every,
            intervals,
            (value) =>
                (settings.every = value === "week" ? "week" : "day"),
        )}
    </Field>
    {#if settings.every === "week"}
        <Field>
            <Label for="{uid}-weekday">On</Label>
            {@render picker(
                `${uid}-weekday`,
                String(settings.weekday),
                days,
                (value) => (settings.weekday = Number(value)),
            )}
        </Field>
    {/if}
    <Field>
        <Label for="{uid}-at" required>At</Label>
        <Input
            id="{uid}-at"
            type="time"
            required
            {disabled}
            bind:value={settings.at}
        />
        {#if settings.timeZone !== localZone}
            <FieldDescription>{settings.timeZone}</FieldDescription>
        {/if}
    </Field>
</div>
<Field>
    <Label for="{uid}-keep">Keep for</Label>
    {@render picker(
        `${uid}-keep`,
        String(settings.keepDays),
        keepOptions,
        (value) => (settings.keepDays = Number(value)),
    )}
</Field>
{#if postgres}
    <label
        class="flex cursor-pointer items-center justify-between gap-4 text-sm font-medium"
    >
        Point-in-time recovery
        <Switch
            checked={settings.pitr}
            {disabled}
            onCheckedChange={(next) => (settings.pitr = next)}
        />
    </label>
{/if}

{#if adding}
    <AddBucketDialog
        {clusterId}
        onclose={() => (adding = false)}
        onadded={(id) => (settings.bucketId = id)}
    />
{/if}
