<!-- Where a backup goes, when it runs and how long it's kept, shared by the setup dialogs. -->
<script lang="ts">
    import { Button } from "$lib/components/ui/button";
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
    import { Input } from "$lib/components/ui/input";
    import {
        InputGroup,
        InputGroupAddon,
        InputGroupInput,
        InputGroupText,
    } from "$lib/components/ui/input-group";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Switch } from "$lib/components/ui/switch";
    import { isCron } from "@clowder/config/cron";
    import { untrack } from "svelte";
    import type { Attachment } from "svelte/attachments";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import AddBucketDialog from "./add-bucket-dialog.svelte";
    import {
        type BackupBucket,
        type BackupSettings,
        keepRules,
        simpleCron,
        simpleSchedule,
        weekdays,
    } from "./backup-settings";

    let {
        clusterId,
        buckets,
        settings = $bindable(),
        postgres,
        volumes = !postgres,
        disabled,
    }: {
        clusterId: string;
        buckets: BackupBucket[];
        settings: BackupSettings;
        /** Shows point-in-time recovery, which only Postgres has. */
        postgres: boolean;
        /** Shows the rules for keeping some backups longer, which Postgres can't have. */
        volumes?: boolean;
        disabled: boolean;
    } = $props();

    const uid = $props.id();

    let adding = $state(false);

    // Any other schedule can only be edited as cron.
    let custom = $state(
        untrack(() => simpleSchedule(settings.cron) === null),
    );

    const simple = $derived(
        simpleSchedule(settings.cron) ?? {
            at: "03:00",
            weekday: null,
        },
    );

    const usable = $derived(
        buckets.filter((bucket) => bucket.status !== "deleting"),
    );

    const intervals = [
        { value: "day", label: "Every day" },
        { value: "week", label: "Every week" },
        { value: "cron", label: "Custom" },
    ];

    const days = weekdays.map((label, day) => ({
        value: String(day),
        label,
    }));

    const localZone =
        Intl.DateTimeFormat().resolvedOptions().timeZone;

    function setInterval(value: string) {
        custom = value === "cron";

        if (!custom)
            settings.cron = simpleCron({
                at: simple.at,
                weekday:
                    value === "week" ? (simple.weekday ?? 0) : null,
            });
    }

    const checkCron: Attachment<HTMLInputElement> = (input) => {
        input.setCustomValidity(
            isCron(settings.cron)
                ? ""
                : "Enter a cron schedule of five fields, like 0 3 * * *.",
        );
    };
</script>

{#snippet zone()}
    {#if settings.timeZone !== localZone}
        <FieldDescription>{settings.timeZone}</FieldDescription>
    {/if}
{/snippet}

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
        !custom && simple.weekday !== null
            ? "sm:grid-cols-3"
            : "grid-cols-2",
    ]}
>
    <Field>
        <Label for="{uid}-every">Runs</Label>
        {@render picker(
            `${uid}-every`,
            custom
                ? "cron"
                : simple.weekday === null
                  ? "day"
                  : "week",
            intervals,
            setInterval,
        )}
    </Field>
    {#if custom}
        <Field>
            <Label for="{uid}-cron" required>Cron schedule</Label>
            <Input
                id="{uid}-cron"
                class="font-mono"
                required
                autocomplete="off"
                spellcheck="false"
                placeholder="0 */6 * * *"
                {disabled}
                bind:value={settings.cron}
                {@attach checkCron}
            />
            {@render zone()}
        </Field>
    {:else}
        {#if simple.weekday !== null}
            <Field>
                <Label for="{uid}-weekday">On</Label>
                {@render picker(
                    `${uid}-weekday`,
                    String(simple.weekday),
                    days,
                    (value) =>
                        (settings.cron = simpleCron({
                            at: simple.at,
                            weekday: Number(value),
                        })),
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
                bind:value={
                    () => simple.at,
                    (at) => {
                        if (at)
                            settings.cron = simpleCron({
                                at: String(at),
                                weekday: simple.weekday,
                            });
                    }
                }
            />
            {@render zone()}
        </Field>
    {/if}
</div>
<Field>
    <Label for="{uid}-keep" required>Keep every backup for</Label>
    <InputGroup>
        <InputGroupInput
            id="{uid}-keep"
            type="number"
            min={1}
            max={3650}
            required
            {disabled}
            bind:value={
                () => settings.keepDays || "",
                (value) => (settings.keepDays = Number(value))
            }
        />
        <InputGroupAddon align="inline-end">
            <InputGroupText>days</InputGroupText>
        </InputGroupAddon>
    </InputGroup>
</Field>
{#if volumes}
    <fieldset class="space-y-2">
        <legend class="text-sm font-medium">
            {postgres ? "Then keep, except of Postgres" : "Then keep"}
        </legend>
        <div class="grid grid-cols-3 gap-3">
            {#each keepRules as { key, label } (key)}
                <Field>
                    <Label
                        for="{uid}-keep-{key}"
                        class="text-xs text-muted-foreground"
                    >
                        {label}
                    </Label>
                    <Input
                        id="{uid}-keep-{key}"
                        type="number"
                        min={1}
                        max={1000}
                        placeholder="–"
                        {disabled}
                        bind:value={
                            () => settings.keep[key] ?? "",
                            (count) =>
                                (settings.keep[key] =
                                    Number(count) || undefined)
                        }
                    />
                </Field>
            {/each}
        </div>
    </fieldset>
{/if}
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
