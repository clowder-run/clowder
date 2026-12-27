<script lang="ts">
    import { orpc, queryClient } from "$lib/api/orpc";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import { Checkbox } from "$lib/components/ui/checkbox";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogPanel,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Field } from "$lib/components/ui/field";
    import {
        Fieldset,
        FieldsetLegend,
    } from "$lib/components/ui/fieldset";
    import { Input } from "$lib/components/ui/input";
    import { Label } from "$lib/components/ui/label";
    import {
        Select,
        SelectContent,
        SelectItem,
        SelectTrigger,
        SelectValue,
    } from "$lib/components/ui/select";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { formatDate } from "$lib/format";
    import type { AppRouterClient } from "@clowder/api/routers/index";
    import {
        apiKeyPresets,
        apiKeyScopeCatalog,
        countScopes,
        detectPreset,
        organizationScopeDomains,
        projectScopeDomains,
        scopeDomainMeta,
        scopeDomains,
        type ApiKeyPermissions,
        type ApiKeyPresetId,
        type ScopeDomain,
    } from "@clowder/db/api-key-scopes";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Copy from "$lib/lunicons/CopyIcon.svelte";
    import ApiKeyTargetPicker from "./api-key-target-picker.svelte";
    import {
        ALL_PROJECTS,
        environmentTarget,
        targetInput,
    } from "./api-key-targets";

    export type ListedApiKey = Awaited<
        ReturnType<AppRouterClient["apiKeys"]["list"]>
    >[number];

    let {
        open = $bindable(false),
        organizationName,
        editing = null,
    }: {
        open: boolean;
        organizationName: string;
        editing?: ListedApiKey | null;
    } = $props();

    type ExpirationChoice =
        | "keep"
        | "never"
        | "7d"
        | "30d"
        | "90d"
        | "365d"
        | "custom";

    const DAY_MS = 86_400_000;

    const targetsQuery = createQuery(() => ({
        ...orpc.apiKeys.listTargets.queryOptions(),
        enabled: open,
    }));

    let keyName = $state("");

    let expirationChoice = $state<ExpirationChoice>("never");

    let customDate = $state("");

    let targets = $state<string[]>([ALL_PROJECTS]);

    let targetsDirty = $state(false);

    type ScopeSelection = Partial<Record<ScopeDomain, string[]>>;

    let fullAccess = $state(true);

    let scopes = $state<ScopeSelection>({});

    let createdKey = $state("");

    let copied = $state(false);

    let formError = $state("");

    const isEditing = $derived(editing !== null);

    const expirationItems = $derived.by(() => {
        const base: { value: ExpirationChoice; label: string }[] = [
            { value: "never", label: "No expiration" },
            { value: "7d", label: "7 days" },
            { value: "30d", label: "30 days" },
            { value: "90d", label: "90 days" },
            { value: "365d", label: "1 year" },
            { value: "custom", label: "Custom date" },
        ];

        if (editing?.expiresAt) {
            const expired =
                editing.expired ||
                new Date(editing.expiresAt).getTime() <= Date.now();

            const label = expired
                ? `Current (expired ${formatDate(editing.expiresAt)})`
                : `Keep current (${formatDate(editing.expiresAt)})`;

            return [{ value: "keep" as const, label }, ...base];
        }

        return base;
    });

    function clonePermissions(
        source: ApiKeyPermissions | null,
    ): ScopeSelection {
        if (!source) return {};

        const next: ScopeSelection = {};

        for (const domain of scopeDomains) {
            const actions = source[domain];

            if (actions?.length) next[domain] = [...actions];
        }

        return next;
    }

    function allCatalogPermissions(): ScopeSelection {
        const next: ScopeSelection = {};

        for (const domain of scopeDomains)
            next[domain] = [...apiKeyScopeCatalog[domain]];

        return next;
    }

    function tomorrowDateInput() {
        const tomorrow = new Date(Date.now() + DAY_MS);

        return tomorrow.toISOString().slice(0, 10);
    }

    function resetForm(key: ListedApiKey | null) {
        createdKey = "";
        copied = false;
        formError = "";
        targetsDirty = false;

        if (!key) {
            keyName = "";
            expirationChoice = "never";
            customDate = tomorrowDateInput();
            targets = [ALL_PROJECTS];
            fullAccess = true;
            scopes = {};

            return;
        }

        const expired = Boolean(
            key.expiresAt &&
            (key.expired ||
                new Date(key.expiresAt).getTime() <= Date.now()),
        );

        keyName = key.name ?? "";
        expirationChoice = key.expiresAt ? "keep" : "never";
        customDate =
            key.expiresAt && !expired
                ? new Date(key.expiresAt).toISOString().slice(0, 10)
                : tomorrowDateInput();
        targets =
            key.targetScope === "all"
                ? [ALL_PROJECTS]
                : key.targets.flatMap((target) =>
                      target.allEnvironments
                          ? [target.projectId]
                          : target.environments.map((env) =>
                                environmentTarget(
                                    target.projectId,
                                    env.id,
                                ),
                            ),
                  );
        fullAccess = key.permissions === null;
        scopes = clonePermissions(key.permissions);
    }

    let lastSessionKey = $state<string | null>(null);

    $effect(() => {
        if (!open) {
            lastSessionKey = null;

            return;
        }

        const nextKey = editing ? `edit:${editing.id}` : "create";

        if (lastSessionKey !== nextKey) {
            lastSessionKey = nextKey;
            resetForm(editing);
        }
    });

    // SAFETY: scopes keys and action lists come directly from apiKeyScopeCatalog.
    const currentPermissions = $derived<ApiKeyPermissions | null>(
        fullAccess ? null : (scopes as ApiKeyPermissions),
    );

    const activePreset = $derived<ApiKeyPresetId>(
        detectPreset(currentPermissions),
    );

    const permissionSummary = $derived.by(() => {
        const preset = apiKeyPresets.find(
            (item) => item.id === activePreset,
        );

        if (preset) return preset.description;

        const count = countScopes(currentPermissions) ?? 0;

        return `Custom · ${count} ${count === 1 ? "permission" : "permissions"}`;
    });

    function selectPreset(preset: (typeof apiKeyPresets)[number]) {
        fullAccess = preset.permissions === null;
        scopes = clonePermissions(preset.permissions);
    }

    function toggleScope(
        domain: ScopeDomain,
        action: string,
        checked: boolean,
    ) {
        const base = fullAccess ? allCatalogPermissions() : scopes;
        fullAccess = false;
        const current = base[domain] ?? [];

        const next = checked
            ? [...new Set([...current, action])]
            : current.filter((item) => item !== action);

        scopes = { ...base, [domain]: next };
    }

    function presetExpiryDays(
        choice: ExpirationChoice,
    ): number | null {
        switch (choice) {
            case "7d":
                return 7;
            case "30d":
                return 30;
            case "90d":
                return 90;
            case "365d":
                return 365;
            default:
                return null;
        }
    }

    function resolveExpiresAt():
        | { ok: true; value: Date | null | undefined }
        | { ok: false; error: string } {
        if (expirationChoice === "keep")
            return { ok: true, value: undefined };

        if (expirationChoice === "never")
            return { ok: true, value: null };

        const days = presetExpiryDays(expirationChoice);

        if (days !== null)
            return {
                ok: true,
                value: new Date(Date.now() + days * DAY_MS),
            };

        if (!customDate)
            return { ok: false, error: "Choose an expiration date." };

        // End of the picked local day so the key works through that date.
        const parsed = new Date(`${customDate}T23:59:59`);

        if (
            Number.isNaN(parsed.getTime()) ||
            parsed.getTime() <= Date.now()
        )
            return {
                ok: false,
                error: "Expiration date must be in the future.",
            };

        return { ok: true, value: parsed };
    }

    async function refreshKeys() {
        await queryClient.invalidateQueries({
            queryKey: orpc.apiKeys.list.key(),
        });
    }

    const createMutationState = createMutation(() =>
        orpc.apiKeys.create.mutationOptions({
            onSuccess: async (data) => {
                createdKey = data.key;
                await refreshKeys();
            },
            onError: (error) => {
                formError = error.message;
            },
        }),
    );

    const updateMutationState = createMutation(() =>
        orpc.apiKeys.update.mutationOptions({
            onSuccess: async () => {
                open = false;
                await refreshKeys();
            },
            onError: (error) => {
                formError = error.message;
            },
        }),
    );

    const pending = $derived(
        createMutationState.isPending ||
            updateMutationState.isPending,
    );

    function handleSubmit(event: SubmitEvent) {
        event.preventDefault();

        if (pending) return;

        formError = "";

        const trimmedName = keyName.trim();

        if (!trimmedName) {
            formError = "Enter a name for this API key.";

            return;
        }

        if (!fullAccess && countScopes(currentPermissions) === 0) {
            formError =
                "Select at least one permission scope, or choose Full access.";

            return;
        }

        const selectedTargets = targetInput(targets);

        if (!selectedTargets && (!editing || targetsDirty)) {
            formError = "Select at least one project.";

            return;
        }

        const resolvedExpiry = resolveExpiresAt();

        if (!resolvedExpiry.ok) {
            formError = resolvedExpiry.error;

            return;
        }

        if (editing) {
            updateMutationState.mutate({
                keyId: editing.id,
                name: trimmedName,
                permissions: currentPermissions,
                targets: targetsDirty
                    ? (selectedTargets ?? undefined)
                    : undefined,
                expiresAt: resolvedExpiry.value,
            });
        } else if (selectedTargets) {
            createMutationState.mutate({
                name: trimmedName,
                permissions: currentPermissions,
                targets: selectedTargets,
                expiresAt: resolvedExpiry.value ?? null,
            });
        }
    }

    async function copyKey() {
        if (!createdKey) return;
        await navigator.clipboard.writeText(createdKey);
        copied = true;
        setTimeout(() => (copied = false), 2000);
    }
</script>

<Dialog bind:open>
    <DialogContent class="max-w-lg">
        <DialogHeader>
            <DialogTitle>
                {#if createdKey}
                    API key created
                {:else if isEditing}
                    Edit API key
                {:else}
                    Create API key
                {/if}
            </DialogTitle>
            <DialogDescription>
                {#if createdKey}
                    Copy this key now; it won't be shown again.
                {:else if isEditing}
                    Changes take effect immediately for requests using
                    this key.
                {:else}
                    Send it as the x-api-key header or Authorization:
                    Bearer token for {organizationName}.
                {/if}
            </DialogDescription>
        </DialogHeader>
        {#if createdKey}
            <DialogPanel class="space-y-3">
                <div
                    class="flex items-start gap-2 rounded-lg border bg-muted/50 p-3"
                >
                    <code
                        class="min-w-0 flex-1 break-all font-mono text-xs select-all"
                    >
                        {createdKey}
                    </code>
                    <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label="Copy API key"
                        onclick={copyKey}
                    >
                        {#if copied}
                            <Check
                                class="size-4"
                                aria-hidden="true"
                            />
                        {:else}
                            <Copy class="size-4" aria-hidden="true" />
                        {/if}
                    </Button>
                </div>
            </DialogPanel>
            <DialogFooter>
                <Button onclick={() => (open = false)}>Done</Button>
            </DialogFooter>
        {:else}
            <form
                id="api-key-form"
                class="contents"
                method="POST"
                onsubmit={handleSubmit}
                aria-busy={pending}
            >
                <DialogPanel
                    class="max-h-[65vh] space-y-5 overflow-y-auto"
                >
                    <Field>
                        <Label for="api-key-name" required>
                            Name
                        </Label>
                        <Input
                            id="api-key-name"
                            bind:value={keyName}
                            required
                            maxlength={64}
                            pattern=".*\S.*"
                            placeholder="CI deploys"
                            autocomplete="off"
                            disabled={pending}
                        />
                    </Field>

                    <Field>
                        <Label for="api-key-expiration">
                            Expiration
                        </Label>
                        <Select
                            value={expirationChoice}
                            items={expirationItems}
                            disabled={pending}
                            onValueChange={(value) => {
                                if (value)
                                    // SAFETY: value comes from expirationItems.
                                    expirationChoice =
                                        value as ExpirationChoice;
                            }}
                        >
                            <SelectTrigger id="api-key-expiration">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each expirationItems as item (item.value)}
                                    <SelectItem
                                        value={item.value}
                                        label={item.label}
                                    >
                                        {item.label}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                    </Field>

                    {#if expirationChoice === "custom"}
                        <Field>
                            <Label for="api-key-custom-date" required>
                                Expires on
                            </Label>
                            <Input
                                id="api-key-custom-date"
                                type="date"
                                min={tomorrowDateInput()}
                                bind:value={customDate}
                                required
                                disabled={pending}
                            />
                        </Field>
                    {/if}

                    <Field>
                        <Label for="api-key-targets">
                            Project access
                        </Label>
                        {#if targetsQuery.isPending}
                            <Skeleton
                                loading
                                class="w-full"
                                label="Loading projects"
                            >
                                <div
                                    class="h-9 rounded-lg sm:h-8"
                                ></div>
                            </Skeleton>
                        {:else if targetsQuery.isError}
                            <Alert variant="error">
                                <AlertDescription>
                                    {targetsQuery.error.message}
                                </AlertDescription>
                            </Alert>
                        {:else}
                            <ApiKeyTargetPicker
                                id="api-key-targets"
                                projects={targetsQuery.data}
                                value={targets}
                                onchange={(next) => {
                                    targets = next;
                                    targetsDirty = true;
                                }}
                                disabled={pending}
                            />
                        {/if}
                        {#if isEditing && !targetsDirty && targets.length === 0}
                            <p class="text-xs text-muted-foreground">
                                Previously selected targets were
                                deleted. Save without changing targets
                                to keep no project access, or pick new
                                ones.
                            </p>
                        {/if}
                    </Field>

                    <Fieldset class="space-y-2">
                        <FieldsetLegend class="text-sm font-medium">
                            Permissions
                        </FieldsetLegend>
                        <div class="flex flex-wrap gap-1.5">
                            {#each apiKeyPresets as preset (preset.id)}
                                <Button
                                    type="button"
                                    size="sm"
                                    variant={activePreset ===
                                    preset.id
                                        ? "default"
                                        : "outline"}
                                    aria-pressed={activePreset ===
                                        preset.id}
                                    disabled={pending}
                                    onclick={() =>
                                        selectPreset(preset)}
                                >
                                    {preset.label}
                                </Button>
                            {/each}
                        </div>
                        <p class="text-xs text-muted-foreground">
                            {permissionSummary}
                        </p>
                    </Fieldset>

                    <div class="space-y-4">
                        {#each [{ title: "Project permissions", domains: projectScopeDomains }, { title: "Organization permissions", domains: organizationScopeDomains }] as group (group.title)}
                            <Fieldset class="space-y-2">
                                <FieldsetLegend
                                    class="text-xs font-medium text-muted-foreground"
                                >
                                    {group.title}
                                </FieldsetLegend>
                                <div
                                    class="divide-y rounded-lg border"
                                >
                                    {#each group.domains as domain (domain)}
                                        {@const meta =
                                            scopeDomainMeta[domain]}
                                        {@const actions =
                                            apiKeyScopeCatalog[
                                                domain
                                            ]}
                                        <div
                                            class="flex flex-wrap items-center justify-between gap-2 px-3 py-2"
                                        >
                                            <span
                                                class="text-sm font-medium"
                                            >
                                                {meta.label}
                                            </span>
                                            <div
                                                class="flex flex-wrap items-center gap-3"
                                            >
                                                {#each actions as action (action)}
                                                    <label
                                                        class="flex cursor-pointer items-center gap-1.5 text-xs"
                                                    >
                                                        <Checkbox
                                                            checked={fullAccess ||
                                                                (
                                                                    scopes[
                                                                        domain
                                                                    ] ??
                                                                    []
                                                                ).includes(
                                                                    action,
                                                                )}
                                                            disabled={pending}
                                                            onCheckedChange={(
                                                                checked,
                                                            ) =>
                                                                toggleScope(
                                                                    domain,
                                                                    action,
                                                                    checked,
                                                                )}
                                                        />
                                                        {meta.actions[
                                                            action
                                                        ] ?? action}
                                                    </label>
                                                {/each}
                                            </div>
                                        </div>
                                    {/each}
                                </div>
                            </Fieldset>
                        {/each}
                    </div>

                    {#if formError}
                        <Alert variant="error" role="alert">
                            <AlertDescription>
                                {formError}
                            </AlertDescription>
                        </Alert>
                    {/if}
                </DialogPanel>
                <DialogFooter>
                    <Button
                        type="button"
                        variant="outline"
                        disabled={pending}
                        onclick={() => (open = false)}
                    >
                        Cancel
                    </Button>
                    <Button type="submit" loading={pending}>
                        {isEditing ? "Save changes" : "Create key"}
                    </Button>
                </DialogFooter>
            </form>
        {/if}
    </DialogContent>
</Dialog>
