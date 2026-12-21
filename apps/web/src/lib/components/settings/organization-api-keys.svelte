<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Badge } from "$lib/components/ui/badge";
    import {
        Button,
        buttonVariants,
    } from "$lib/components/ui/button";
    import { Card, CardPanel } from "$lib/components/ui/card";
    import {
        Empty,
        EmptyDescription,
        EmptyHeader,
        EmptyMedia,
        EmptyTitle,
    } from "$lib/components/ui/empty";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Separator } from "$lib/components/ui/separator";
    import { Skeleton } from "$lib/components/ui/skeleton";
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
    import Ellipsis from "phosphor-svelte/lib/DotsThreeIcon";
    import KeyRound from "phosphor-svelte/lib/KeyIcon";
    import PencilSimple from "phosphor-svelte/lib/PencilSimpleIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import Trash2 from "phosphor-svelte/lib/TrashIcon";
    import { onMount } from "svelte";
    import ApiKeyDialog, {
        type ListedApiKey,
    } from "./api-key-dialog.svelte";
    import ConfirmDialog from "./confirm-dialog.svelte";
    import SettingsSection from "./settings-section.svelte";

    let {
        organization,
    }: { organization: { id: string; name: string } } = $props();

    const keysQuery = createQuery(() =>
        orpc.apiKeys.list.queryOptions(),
    );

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

    function expiryLabel(key: ListedApiKey, currentNow: number) {
        if (!key.expiresAt) return "Never expires";

        return isExpired(key, currentNow)
            ? `Expired ${formatDate(key.expiresAt)}`
            : `Expires ${formatDate(key.expiresAt)}`;
    }
</script>

<SettingsSection
    title="API keys"
    description="Keys let scripts, CI, and MCP clients call the Clowder API for {organization.name}."
    count={keysQuery.data
        ? `${keysQuery.data.length} ${keysQuery.data.length === 1 ? "key" : "keys"}`
        : undefined}
>
    {#snippet actions()}
        <Button
            variant="outline"
            href="/api-reference"
            target="_blank"
            rel="noreferrer"
        >
            API docs
        </Button>
        <Button onclick={openCreate}>
            <Plus class="size-4" aria-hidden="true" />
            Create key
        </Button>
    {/snippet}
    {#if keysQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                {keysQuery.error.message}
            </AlertDescription>
        </Alert>
    {/if}
    {#if keysQuery.isSuccess && keysQuery.data.length === 0}
        <Empty framed>
            <EmptyHeader>
                <EmptyMedia variant="icon">
                    <KeyRound aria-hidden="true" />
                </EmptyMedia>
                <EmptyTitle>No API keys yet</EmptyTitle>
                <EmptyDescription>
                    Create a key to call the Clowder API from scripts
                    and CI.
                </EmptyDescription>
            </EmptyHeader>
        </Empty>
    {:else if keysQuery.isPending || keysQuery.data?.length}
        <Card>
            <CardPanel class="p-0">
                {#if keysQuery.isPending}
                    <Skeleton
                        loading
                        count={2}
                        gap={1}
                        label="Loading API keys"
                    >
                        <div
                            class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 p-3"
                        >
                            <span
                                class="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                            >
                                <KeyRound
                                    class="size-5"
                                    aria-hidden="true"
                                />
                            </span>
                            <div class="min-w-0">
                                <h3
                                    class="truncate text-sm font-medium leading-5"
                                >
                                    CI deploys
                                </h3>
                                <p
                                    class="mt-1 truncate text-xs leading-5 text-muted-foreground"
                                >
                                    clowder_abc… &middot; Full access
                                    &middot; Created 1/1/2026
                                </p>
                            </div>
                            <span class="size-8 sm:size-7"></span>
                        </div>
                    </Skeleton>
                {:else if keysQuery.data}
                    <ul>
                        {#each keysQuery.data as key, index (key.id)}
                            {@const expired = isExpired(key, now)}
                            <li class="min-w-0">
                                {#if index > 0}<Separator />{/if}
                                <div
                                    class="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 p-3"
                                    class:opacity-64={expired}
                                >
                                    <span
                                        class="flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                                    >
                                        <KeyRound
                                            class="size-5"
                                            aria-hidden="true"
                                        />
                                    </span>
                                    <div class="min-w-0">
                                        <h3
                                            class="flex min-w-0 items-center gap-2 text-sm font-medium leading-5"
                                            title={key.name ??
                                                "Unnamed key"}
                                        >
                                            <span class="truncate">
                                                {key.name ??
                                                    "Unnamed key"}
                                            </span>
                                            {#if expired}
                                                <Badge
                                                    variant="error"
                                                >
                                                    Expired
                                                </Badge>
                                            {:else if isExpiringSoon(key, now)}
                                                <Badge
                                                    variant="warning"
                                                >
                                                    Expires soon
                                                </Badge>
                                            {/if}
                                        </h3>
                                        <p
                                            class="mt-1 truncate text-xs leading-5 text-muted-foreground"
                                        >
                                            <span class="font-mono">
                                                {key.start}…
                                            </span>
                                            &middot; {scopeSummary(
                                                key,
                                            )}
                                            &middot; {targetSummary(
                                                key,
                                            )}
                                        </p>
                                        <p
                                            class="truncate text-xs leading-5 text-muted-foreground"
                                        >
                                            {expiryLabel(key, now)}
                                            &middot;
                                            {#if key.lastRequest}
                                                Last used {ago(
                                                    key.lastRequest,
                                                    now,
                                                )}
                                            {:else}
                                                Never used
                                            {/if}
                                            &middot; Created {formatDate(
                                                key.createdAt,
                                            )}
                                        </p>
                                    </div>
                                    <Menu>
                                        <MenuTrigger
                                            class={buttonVariants({
                                                variant: "ghost",
                                                size: "icon-sm",
                                            })}
                                            aria-label={`Actions for ${key.name ?? "unnamed key"}`}
                                        >
                                            <Ellipsis
                                                class="size-4"
                                                aria-hidden="true"
                                            />
                                        </MenuTrigger>
                                        <MenuPopup align="end">
                                            <MenuItem
                                                onclick={() =>
                                                    openEdit(key)}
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
                                                <Trash2
                                                    aria-hidden="true"
                                                />
                                                Delete
                                            </MenuItem>
                                        </MenuPopup>
                                    </Menu>
                                </div>
                            </li>
                        {/each}
                    </ul>
                {/if}
            </CardPanel>
        </Card>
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
    title="Delete API key?"
    description="Anything using this key will stop working."
    confirmLabel="Delete"
    pending={deleteState.isPending}
    error={deleteState.error?.message ?? ""}
    onconfirm={() => deleteState.mutate({ keyId: deleteId })}
/>
