<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import {
        Table,
        TableBody,
        TableCell,
        TableHead,
        TableHeader,
        TableRow,
    } from "$lib/components/ui/table";
    import { ago, formatDate } from "$lib/format";
    import {
        apiKeyPresets,
        countScopes,
        detectPreset,
    } from "@clowder/db/api-key-scopes";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { parseAsBoolean, useQueryState } from "nuqs-svelte";
    import Calendar from "$lib/lunicons/CalendarBlankIcon.svelte";
    import Clock from "$lib/lunicons/HistoryIcon.svelte";
    import Ellipsis from "$lib/lunicons/MoreHorizontalIcon.svelte";
    import Hourglass from "$lib/lunicons/HourglassIcon.svelte";
    import KeyRound from "$lib/lunicons/KeyIcon.svelte";
    import PencilSimple from "$lib/lunicons/EditIcon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import Shield from "$lib/lunicons/ShieldIcon.svelte";
    import Trash2 from "$lib/lunicons/TrashIcon.svelte";
    import { onMount } from "svelte";
    import ApiKeyDialog, {
        type ListedApiKey,
    } from "./api-key-dialog.svelte";
    import ColumnHead from "./column-head.svelte";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        organization,
    }: { organization: { id: string; name: string } } = $props();

    const keysQuery = createQuery(() =>
        orpc.apiKeys.list.queryOptions(),
    );

    // Which key it is and when it stops working stays on a phone; the rest needs room.
    const wide = "@max-xl:hidden";

    const widest = "@max-3xl:hidden";

    const createOpen = useQueryState(
        "createKey",
        parseAsBoolean.withDefault(false),
    );

    let editOpen = $state(false);

    let editingKey = $state<ListedApiKey | null>(null);

    let deleteId = $state("");

    let deleteOpen = $state(false);

    let now = $state(Date.now());

    onMount(() => {
        const clock = setInterval(() => (now = Date.now()), 60_000);

        return () => clearInterval(clock);
    });

    const deleteState = createMutation(() =>
        orpc.apiKeys.delete.mutationOptions({
            onSuccess: async () => {
                deleteOpen = false;
                await queryClient.invalidateQueries({
                    queryKey: orpc.apiKeys.list.key(),
                });
            },
        }),
    );

    function openCreate() {
        createOpen.set(true);
    }

    function openEdit(key: ListedApiKey) {
        editingKey = key;
        editOpen = true;
    }

    function askDelete(keyId: string) {
        deleteId = keyId;
        deleteState.reset();
        deleteOpen = true;
    }

    const SEVEN_DAYS_MS = 7 * 86_400_000;

    function isExpired(key: ListedApiKey, currentNow: number) {
        return Boolean(
            key.expiresAt &&
            new Date(key.expiresAt).getTime() <= currentNow,
        );
    }

    function isExpiringSoon(key: ListedApiKey, currentNow: number) {
        if (!key.expiresAt || isExpired(key, currentNow))
            return false;

        const remaining =
            new Date(key.expiresAt).getTime() - currentNow;

        return remaining > 0 && remaining <= SEVEN_DAYS_MS;
    }

    function scopeSummary(key: ListedApiKey) {
        const presetId = detectPreset(key.permissions);

        const preset = apiKeyPresets.find(
            (item) => item.id === presetId,
        );

        if (preset) return preset.label;

        const count = countScopes(key.permissions) ?? 0;

        return `${count} ${count === 1 ? "scope" : "scopes"}`;
    }

    function environmentCountLabel(
        environments: ListedApiKey["targets"][number]["environments"],
    ) {
        if (environments.length === 0) return "no environments";

        if (environments.length === 1) return environments[0]!.name;

        return `${environments.length} environments`;
    }

    function targetSummary(key: ListedApiKey) {
        if (key.targetScope === "all") return "All projects";

        if (key.targets.length === 0) return "No projects";

        if (key.targets.length === 1) {
            const [target] = key.targets;

            if (!target) return "No projects";

            if (target.allEnvironments) return target.projectName;

            return `${target.projectName} (${environmentCountLabel(target.environments)})`;
        }

        return `${key.targets.length} projects`;
    }
</script>

<SettingsSection
    title="API keys"
    count={keysQuery.data?.length}
    error={keysQuery.error?.message}
    loading={keysQuery.isPending}
    empty={keysQuery.data?.length === 0 && "No API keys yet"}
>
    {#snippet actions()}
        <Button
            size="sm"
            variant="ghost"
            href="/api-reference"
            target="_blank"
            rel="noreferrer"
        >
            API docs
        </Button>
        <Button size="sm" variant="outline" onclick={openCreate}>
            <Plus aria-hidden="true" />
            Create key
        </Button>
    {/snippet}
    {#if keysQuery.data}
        <Table variant="card">
            <TableHeader>
                <TableRow>
                    <ColumnHead icon={KeyRound} label="Key" />
                    <ColumnHead
                        icon={Shield}
                        label="Access"
                        class={wide}
                    />
                    <ColumnHead
                        icon={Clock}
                        label="Last used"
                        class={wide}
                    />
                    <ColumnHead
                        icon={Calendar}
                        label="Created"
                        class={widest}
                    />
                    <ColumnHead icon={Hourglass} label="Expires" />
                    <TableHead class="w-10">
                        <span class="sr-only">Actions</span>
                    </TableHead>
                </TableRow>
            </TableHeader>
            <TableBody>
                {#each keysQuery.data as key (key.id)}
                    {@const name = key.name ?? "Unnamed key"}
                    {@const expired = isExpired(key, now)}
                    {@const faded = expired && "opacity-64"}
                    <TableRow>
                        <TableCell
                            class={[
                                "min-w-24 whitespace-normal",
                                faded,
                            ]}
                        >
                            <span
                                class="line-clamp-1 leading-5 font-medium wrap-anywhere"
                                title={name}
                            >
                                {name}
                            </span>
                            <span
                                class="block font-mono text-xs leading-4 text-muted-foreground"
                            >
                                {key.start}…
                            </span>
                        </TableCell>
                        <TableCell
                            class={[
                                "min-w-28 whitespace-normal",
                                wide,
                                faded,
                            ]}
                        >
                            <span class="block leading-5">
                                {scopeSummary(key)}
                            </span>
                            <span
                                class="line-clamp-1 text-xs leading-4 wrap-anywhere text-muted-foreground"
                                title={targetSummary(key)}
                            >
                                {targetSummary(key)}
                            </span>
                        </TableCell>
                        <TableCell
                            class={[
                                "text-muted-foreground",
                                wide,
                                faded,
                            ]}
                        >
                            {key.lastRequest
                                ? ago(key.lastRequest, now)
                                : "Never"}
                        </TableCell>
                        <TableCell
                            class={[
                                "text-muted-foreground tabular-nums",
                                widest,
                                faded,
                            ]}
                        >
                            {formatDate(key.createdAt)}
                        </TableCell>
                        <TableCell class="tabular-nums">
                            {#if !key.expiresAt}
                                <span class="text-muted-foreground">
                                    Never
                                </span>
                            {:else if expired}
                                <Badge variant="error">
                                    Expired {formatDate(
                                        key.expiresAt,
                                    )}
                                </Badge>
                            {:else if isExpiringSoon(key, now)}
                                <Badge variant="warning">
                                    {formatDate(key.expiresAt)}
                                </Badge>
                            {:else}
                                <span class="text-muted-foreground">
                                    {formatDate(key.expiresAt)}
                                </span>
                            {/if}
                        </TableCell>
                        <TableCell class="text-end">
                            <Menu>
                                <MenuTrigger
                                    class={[
                                        buttonVariants({
                                            variant: "ghost",
                                            size: "icon-sm",
                                        }),
                                        "text-muted-foreground",
                                    ]}
                                    aria-label="Actions for {key.name ??
                                        'unnamed key'}"
                                >
                                    <Ellipsis aria-hidden="true" />
                                </MenuTrigger>
                                <MenuPopup align="end">
                                    <MenuItem
                                        onclick={() => openEdit(key)}
                                    >
                                        <PencilSimple
                                            aria-hidden="true"
                                        />
                                        Edit
                                    </MenuItem>
                                    <MenuItem
                                        variant="destructive"
                                        onclick={() =>
                                            askDelete(key.id)}
                                    >
                                        <Trash2 aria-hidden="true" />
                                        Delete
                                    </MenuItem>
                                </MenuPopup>
                            </Menu>
                        </TableCell>
                    </TableRow>
                {/each}
            </TableBody>
        </Table>
    {/if}
</SettingsSection>

<ApiKeyDialog
    bind:open={createOpen.current}
    organizationName={organization.name}
/>

<ApiKeyDialog
    bind:open={editOpen}
    organizationName={organization.name}
    editing={editingKey}
/>

<ConfirmDialog
    bind:open={deleteOpen}
    title={`Delete ${keysQuery.data?.find(({ id }) => id === deleteId)?.name ?? "this API key"}?`}
    description="Anything using this key stops working at once. This can't be undone."
    confirmLabel="Delete key"
    pending={deleteState.isPending}
    error={deleteState.error?.message ?? ""}
    onconfirm={() => deleteState.mutate({ keyId: deleteId })}
/>
