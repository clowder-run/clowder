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
    import {
        Field,
        FieldDescription,
    } from "$lib/components/ui/field";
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
    import Check from "phosphor-svelte/lib/CheckIcon";
    import Copy from "phosphor-svelte/lib/CopyIcon";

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

    type ProjectSelection = {
        allEnvironments: boolean;
        environmentIds: string[];
    };

    const DAY_MS = 86_400_000;

    const presetItems: { value: ApiKeyPresetId; label: string }[] = [
        ...apiKeyPresets.map((preset) => ({
            value: preset.id,
            label: preset.label,
        })),
        { value: "custom", label: "Custom" },
    ];

    const targetScopeItems = [
        { value: "all", label: "All projects" },
        { value: "selected", label: "Selected projects" },
    ];

    const targetsQuery = createQuery(() => ({
        ...orpc.apiKeys.listTargets.queryOptions(),
        enabled: open,
    }));

    let keyName = $state("");

    let expirationChoice = $state<ExpirationChoice>("never");

    let customDate = $state("");

    let targetScope = $state<"all" | "selected">("all");

    let selectedProjects = $state<Record<string, ProjectSelection>>(
        {},
    );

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
            targetScope = "all";
            selectedProjects = {};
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
        targetScope = key.targetScope;

        const nextProjects: Record<string, ProjectSelection> = {};

        for (const target of key.targets) {
            nextProjects[target.projectId] = {
                allEnvironments: target.allEnvironments,
                environmentIds: target.environments.map(
                    (env) => env.id,
                ),
            };
        }

        selectedProjects = nextProjects;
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

    const activePresetDescription = $derived(
        apiKeyPresets.find((preset) => preset.id === activePreset)
            ?.description,
    );

    function selectPreset(next: string | null) {
        if (!next) return;

        if (next === "full") {
            fullAccess = true;
            scopes = {};

            return;
        }

        if (next === "custom") {
            if (fullAccess) {
                fullAccess = false;
                scopes = allCatalogPermissions();
            }

            return;
        }

        const preset = apiKeyPresets.find((item) => item.id === next);

        if (!preset) return;

        fullAccess = false;
        scopes = clonePermissions(preset.permissions);
    }

    function toggleScope(
        domain: ScopeDomain,
        action: string,
        checked: boolean,
    ) {
        fullAccess = false;
        const current = scopes[domain] ?? [];

        const next = checked
            ? [...new Set([...current, action])]
            : current.filter((item) => item !== action);

        scopes = { ...scopes, [domain]: next };
    }

    function toggleProject(projectId: string, checked: boolean) {
        targetsDirty = true;

        if (checked) {
            selectedProjects = {
                ...selectedProjects,
                [projectId]: {
                    allEnvironments: true,
                    environmentIds: [],
                },
            };

            return;
        }

        const { [projectId]: _removed, ...rest } = selectedProjects;
        selectedProjects = rest;
    }

    function setProjectAllEnvironments(
        projectId: string,
        allEnvironments: boolean,
        allIds: string[],
    ) {
        const current = selectedProjects[projectId];

        if (!current) return;

        targetsDirty = true;

        selectedProjects = {
            ...selectedProjects,
            [projectId]: {
                allEnvironments,
                environmentIds: allEnvironments
                    ? []
                    : current.environmentIds.length
                      ? current.environmentIds
                      : allIds.slice(0, 1),
            },
        };
    }

    function toggleEnvironment(
        projectId: string,
        environmentId: string,
        checked: boolean,
    ) {
        const current = selectedProjects[projectId];

        if (!current) return;

        targetsDirty = true;

        const next = checked
            ? [...new Set([...current.environmentIds, environmentId])]
            : current.environmentIds.filter(
                  (id) => id !== environmentId,
              );

        selectedProjects = {
            ...selectedProjects,
            [projectId]: {
                ...current,
                environmentIds: next,
            },
        };
    }

    const hasEmptySelectedTargets = $derived(
        targetScope === "selected" &&
            (Object.keys(selectedProjects).length === 0 ||
                Object.values(selectedProjects).some(
                    (selection) =>
                        !selection.allEnvironments &&
                        selection.environmentIds.length === 0,
                )),
    );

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

    function resolveTargets():
        | {
              ok: true;
              value:
                  | { scope: "all" }
                  | {
                        scope: "selected";
                        projects: {
                            projectId: string;
                            environmentIds: string[] | null;
                        }[];
                    };
          }
        | { ok: false; error: string } {
        if (targetScope === "all")
            return { ok: true, value: { scope: "all" } };

        const entries = Object.entries(selectedProjects);

        if (entries.length === 0)
            return {
                ok: false,
                error: "Select at least one project.",
            };

        for (const [, selection] of entries) {
            if (
                !selection.allEnvironments &&
                selection.environmentIds.length === 0
            )
                return {
                    ok: false,
                    error: "Select at least one environment for each restricted project.",
                };
        }

        return {
            ok: true,
            value: {
                scope: "selected",
                projects: entries.map(([projectId, selection]) => ({
                    projectId,
                    environmentIds: selection.allEnvironments
                        ? null
                        : selection.environmentIds,
                })),
            },
        };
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

        let resolvedTargetsValue:
            | { scope: "all" }
            | {
                  scope: "selected";
                  projects: {
                      projectId: string;
                      environmentIds: string[] | null;
                  }[];
              }
            | undefined;

        if (!editing || targetsDirty) {
            const resolvedTargets = resolveTargets();

            if (!resolvedTargets.ok) {
                formError = resolvedTargets.error;

                return;
            }

            resolvedTargetsValue = resolvedTargets.value;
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
                targets: resolvedTargetsValue,
                expiresAt: resolvedExpiry.value,
            });
        } else {
            createMutationState.mutate({
                name: trimmedName,
                permissions: currentPermissions,
                targets: resolvedTargetsValue ?? { scope: "all" },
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

                    <div class="grid gap-4 sm:grid-cols-2">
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
                                <SelectTrigger
                                    id="api-key-expiration"
                                >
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

                        <Field>
                            <Label for="api-key-target-scope">
                                Project access
                            </Label>
                            <Select
                                value={targetScope}
                                items={targetScopeItems}
                                disabled={pending}
                                onValueChange={(value) => {
                                    if (
                                        (value === "all" ||
                                            value === "selected") &&
                                        value !== targetScope
                                    ) {
                                        targetScope = value;
                                        targetsDirty = true;
                                    }
                                }}
                            >
                                <SelectTrigger
                                    id="api-key-target-scope"
                                >
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {#each targetScopeItems as item (item.value)}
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
                    </div>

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

                    {#if targetScope === "selected"}
                        <Fieldset class="space-y-2">
                            <FieldsetLegend
                                class="text-sm font-medium"
                            >
                                Projects &amp; environments
                            </FieldsetLegend>
                            {#if isEditing && !targetsDirty && hasEmptySelectedTargets}
                                <p
                                    class="text-xs text-muted-foreground"
                                >
                                    Previously selected targets were
                                    deleted. Save without changing
                                    targets to keep no project access,
                                    or pick new targets below.
                                </p>
                            {/if}
                            {#if targetsQuery.isPending}
                                <Skeleton
                                    loading
                                    count={2}
                                    gap={8}
                                    label="Loading projects"
                                >
                                    <div class="h-9 rounded-lg"></div>
                                </Skeleton>
                            {:else if targetsQuery.isError}
                                <Alert variant="error">
                                    <AlertDescription>
                                        {targetsQuery.error.message}
                                    </AlertDescription>
                                </Alert>
                            {:else if targetsQuery.data?.length === 0}
                                <p
                                    class="text-xs text-muted-foreground"
                                >
                                    No projects in this organization
                                    yet.
                                </p>
                            {:else if targetsQuery.data}
                                <div
                                    class="divide-y rounded-lg border"
                                >
                                    {#each targetsQuery.data as project (project.id)}
                                        {@const selection =
                                            selectedProjects[
                                                project.id
                                            ]}
                                        {@const allEnvIds =
                                            project.environments.map(
                                                (env) => env.id,
                                            )}
                                        <div class="p-2.5">
                                            <label
                                                class="flex cursor-pointer items-center justify-between gap-2 text-sm"
                                            >
                                                <span
                                                    class="flex min-w-0 items-center gap-2"
                                                >
                                                    <Checkbox
                                                        checked={Boolean(
                                                            selection,
                                                        )}
                                                        disabled={pending}
                                                        onCheckedChange={(
                                                            checked,
                                                        ) =>
                                                            toggleProject(
                                                                project.id,
                                                                checked,
                                                            )}
                                                    />
                                                    <span
                                                        class="truncate font-medium"
                                                    >
                                                        {project.name}
                                                    </span>
                                                </span>
                                                <span
                                                    class="shrink-0 text-xs text-muted-foreground"
                                                >
                                                    {project.clusterName}
                                                </span>
                                            </label>

                                            {#if selection}
                                                <div
                                                    class="mt-2 ml-6 space-y-2 border-l pl-3"
                                                >
                                                    <label
                                                        class="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground"
                                                    >
                                                        <Checkbox
                                                            checked={selection.allEnvironments}
                                                            disabled={pending}
                                                            onCheckedChange={(
                                                                checked,
                                                            ) =>
                                                                setProjectAllEnvironments(
                                                                    project.id,
                                                                    checked,
                                                                    allEnvIds,
                                                                )}
                                                        />
                                                        All environments
                                                        (including future
                                                        ones)
                                                    </label>

                                                    {#if !selection.allEnvironments}
                                                        <div
                                                            class="flex flex-wrap gap-x-4 gap-y-1.5"
                                                        >
                                                            {#each project.environments as env (env.id)}
                                                                <label
                                                                    class="flex cursor-pointer items-center gap-1.5 text-xs"
                                                                >
                                                                    <Checkbox
                                                                        checked={selection.environmentIds.includes(
                                                                            env.id,
                                                                        )}
                                                                        disabled={pending}
                                                                        onCheckedChange={(
                                                                            checked,
                                                                        ) =>
                                                                            toggleEnvironment(
                                                                                project.id,
                                                                                env.id,
                                                                                checked,
                                                                            )}
                                                                    />
                                                                    {env.name}
                                                                </label>
                                                            {/each}
                                                        </div>
                                                    {/if}
                                                </div>
                                            {/if}
                                        </div>
                                    {/each}
                                </div>
                            {/if}
                        </Fieldset>
                    {/if}

                    <Field>
                        <Label for="api-key-preset">
                            Permissions
                        </Label>
                        <Select
                            value={activePreset}
                            items={presetItems}
                            disabled={pending}
                            onValueChange={selectPreset}
                        >
                            <SelectTrigger id="api-key-preset">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {#each presetItems as item (item.value)}
                                    <SelectItem
                                        value={item.value}
                                        label={item.label}
                                    >
                                        {item.label}
                                    </SelectItem>
                                {/each}
                            </SelectContent>
                        </Select>
                        {#if activePresetDescription}
                            <FieldDescription>
                                {activePresetDescription}
                            </FieldDescription>
                        {/if}
                    </Field>

                    {#if !fullAccess}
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
                                                scopeDomainMeta[
                                                    domain
                                                ]}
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
                                                                checked={(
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
                                                            {meta
                                                                .actions[
                                                                action
                                                            ] ??
                                                                action}
                                                        </label>
                                                    {/each}
                                                </div>
                                            </div>
                                        {/each}
                                    </div>
                                </Fieldset>
                            {/each}
                        </div>
                    {/if}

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
