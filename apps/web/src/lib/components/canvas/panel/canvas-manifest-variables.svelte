<!-- Variables for Kubernetes manifests: each container's `env`, edited in the manifests' draft. -->
<script lang="ts">
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import {
        Alert,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import {
        VariableHeader,
        VariableRow,
        VariableValue,
    } from "$lib/components/ui/variable";
    import ReferenceInput from "$lib/components/variables/reference-input.svelte";
    import {
        displayReferences,
        hasReference,
    } from "$lib/components/variables/reference-options";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import Braces from "phosphor-svelte/lib/BracketsCurlyIcon";
    import Check from "phosphor-svelte/lib/CheckIcon";
    import EllipsisVertical from "phosphor-svelte/lib/DotsThreeVerticalIcon";
    import FileCode from "phosphor-svelte/lib/FileCodeIcon";
    import Link2 from "phosphor-svelte/lib/LinkSimpleIcon";
    import Plus from "phosphor-svelte/lib/PlusIcon";
    import X from "phosphor-svelte/lib/XIcon";
    import { createQuery } from "@tanstack/svelte-query";
    import { parseAsString, useQueryState } from "nuqs-svelte";
    import { manifestWorkloads } from "@clowder/kubernetes/documents";
    import type { CanvasResource } from "../graph";
    import ManifestVariableDialog from "./manifest-variable-dialog.svelte";
    import {
        manifestContainers,
        manifestEnvironment,
        setManifestEnvironment,
    } from "./manifest-edits";

    let {
        resource,
        onraw,
    }: {
        resource: CanvasResource;
        /** Opens the Manifests tab, for whatever the guided editor can't change. */
        onraw: () => void;
    } = $props();

    const input = $derived({
        projectId: resource.projectId,
        resourceId: resource.id,
    });

    const resourceQuery = createQuery(() =>
        orpc.resources.getResource.queryOptions({ input }),
    );

    const projectQuery = createQuery(() =>
        orpc.projects.getProject.queryOptions({
            input: { projectId: resource.projectId },
        }),
    );

    const readOnly = $derived(
        !projectQuery.isSuccess ||
            projectQuery.data.managedResourceId === resource.id,
    );

    const referencesQuery = createQuery(() =>
        orpc.resources.listVariableReferences.queryOptions({
            input,
            enabled: projectQuery.isSuccess && !readOnly,
        }),
    );

    const references = $derived(referencesQuery.data ?? []);

    const names = $derived(
        new Map(references.map((target) => [target.id, target.name])),
    );

    // Manifests that don't parse can only be fixed as YAML; nothing here writes over them.
    const parsed = $derived.by(() => {
        try {
            return {
                workloads: manifestWorkloads(
                    resourceQuery.data?.draftSpec ?? "",
                ),
                invalid: "",
            };
        } catch (cause) {
            return {
                workloads: [],
                invalid:
                    cause instanceof Error
                        ? cause.message
                        : "The manifests can't be read.",
            };
        }
    });

    const containers = $derived(manifestContainers(parsed.workloads));

    const rows = $derived(
        manifestEnvironment(parsed.workloads).map((row) => ({
            ...row,
            id: `${row.kind}/${row.workload}/${row.container}/${row.key}`,
        })),
    );

    type Row = (typeof rows)[number];

    const search = useQueryState(
        "variableSearch",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const needle = $derived(
        search.current?.trim().toLowerCase() ?? "",
    );

    const shown = $derived(
        rows.filter((row) => row.key.toLowerCase().includes(needle)),
    );

    let revealed = $state(new Set<string>());

    function toggle(id: string) {
        const next = new Set(revealed);

        if (!next.delete(id)) next.add(id);

        revealed = next;
    }

    let saving = $state(false);

    let error = $state("");

    let adding = $state(false);

    let editing = $state<Row>();

    let editValue = $state("");

    let removing = $state<Row>();

    // Edits apply to the freshest draft, and the server refuses the write if it changed meanwhile.
    async function save(edit: (spec: string) => string) {
        saving = true;
        error = "";

        try {
            const current = await queryClient.fetchQuery(
                orpc.resources.getResource.queryOptions({
                    input,
                    staleTime: 0,
                }),
            );

            const updated = await client.resources.updateComposeSpec({
                ...input,
                spec: edit(current.draftSpec ?? ""),
                expectedSpec: current.draftSpec,
                expectedSource: null,
            });

            queryClient.setQueryData(
                orpc.resources.getResource.queryKey({ input }),
                updated,
            );
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.key(),
            });

            return true;
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Unable to update the manifests.";

            return false;
        } finally {
            saving = false;
        }
    }

    function saveRow(row: Row, value: string | undefined) {
        return save((spec) =>
            setManifestEnvironment(
                spec,
                row.kind,
                row.workload,
                row.container,
                row.key,
                value,
            ),
        );
    }

    async function update() {
        if (!editing || saving) return;

        if (await saveRow(editing, editValue)) editing = undefined;
    }
</script>

<div class="space-y-4">
    <VariableHeader
        count={rows.length}
        search={search.current}
        onsearch={(value) => void search.set(value)}
    >
        <Button size="sm" variant="ghost" onclick={onraw}>
            <FileCode class="size-4" aria-hidden="true" />
            Edit Manifests
        </Button>
        {#if !readOnly && containers.length}
            <Button
                size="sm"
                variant="outline"
                onclick={() => {
                    error = "";
                    adding = true;
                }}
            >
                <Plus class="size-4" aria-hidden="true" />
                New Variable
            </Button>
        {/if}
    </VariableHeader>

    <div class="border-t"></div>

    {#if error && !removing && !adding}
        <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
        </Alert>
    {/if}

    {#if resourceQuery.isPending}
        <Skeleton loading count={3} label="Loading variables">
            <div
                class="flex h-10 items-center gap-4 px-4 font-mono text-sm"
            >
                <span>VARIABLE_NAME</span>
                <span>*******</span>
            </div>
        </Skeleton>
    {:else if resourceQuery.isError}
        <Alert variant="error">
            <AlertDescription>
                Unable to load variables: {resourceQuery.error
                    .message}
            </AlertDescription>
        </Alert>
    {:else if parsed.invalid}
        <Alert variant="error">
            <AlertDescription>
                {parsed.invalid} Fix the manifests to edit their variables.
            </AlertDescription>
        </Alert>
    {:else if !containers.length}
        <p
            class="rounded-md border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
        >
            No Deployment, StatefulSet, DaemonSet or CronJob to set
            variables on. Edit the manifests directly.
        </p>
    {:else if !rows.length}
        <p
            class="rounded-md border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
        >
            No variables yet. Add one to a container's env.
        </p>
    {:else}
        <ul>
            {#each shown as variable (variable.id)}
                <VariableRow
                    name={variable.key}
                    description={containers.length > 1
                        ? `${variable.workload} · ${variable.container}`
                        : undefined}
                >
                    {#snippet icon()}
                        {#if variable.value === null}
                            <span
                                class="flex"
                                title="Set from a Secret, ConfigMap or field"
                            >
                                <Link2
                                    class="size-4 text-muted-foreground"
                                    aria-label="Set from a reference"
                                />
                            </span>
                        {:else if hasReference(variable.value)}
                            <Link2
                                class="size-4 text-muted-foreground"
                                aria-label="References another resource"
                            />
                        {:else}
                            <Braces
                                class="size-4 text-muted-foreground"
                                aria-hidden="true"
                            />
                        {/if}
                    {/snippet}
                    {#if variable.value === null}
                        <p class="text-sm text-muted-foreground">
                            From a Secret, ConfigMap or field
                        </p>
                    {:else if editing?.id === variable.id}
                        <form
                            class="col-span-2 flex items-center gap-1 py-1"
                            onsubmit={(event) => {
                                event.preventDefault();
                                void update();
                            }}
                        >
                            <ReferenceInput
                                bind:value={editValue}
                                label="{variable.key} value"
                                targets={references}
                                projectId={resource.projectId}
                                loading={referencesQuery.isPending}
                                autofocus
                                onsubmit={() => void update()}
                                onescape={() => (editing = undefined)}
                            />
                            <Button
                                size="icon-sm"
                                variant="ghost"
                                type="button"
                                aria-label="Cancel editing {variable.key}"
                                onclick={() => (editing = undefined)}
                            >
                                <X
                                    class="size-4"
                                    aria-hidden="true"
                                />
                            </Button>
                            <Button
                                size="icon-sm"
                                variant="ghost"
                                type="submit"
                                aria-label="Save {variable.key}"
                                loading={saving}
                                disabled={saving}
                            >
                                <Check
                                    class="size-4"
                                    aria-hidden="true"
                                />
                            </Button>
                        </form>
                    {:else}
                        {@const value = variable.value}
                        <VariableValue
                            name={variable.key}
                            value={displayReferences(value, names)}
                            visible={revealed.has(variable.id)}
                            ontoggle={() => toggle(variable.id)}
                            oncopy={() =>
                                void navigator.clipboard.writeText(
                                    value,
                                )}
                        />
                    {/if}
                    {#snippet menu()}
                        {#if editing?.id !== variable.id && !readOnly}
                            <Menu>
                                <MenuTrigger
                                    class="flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                                    aria-label="{variable.key} actions"
                                >
                                    <EllipsisVertical
                                        class="size-4"
                                        aria-hidden="true"
                                    />
                                </MenuTrigger>
                                <MenuPopup
                                    align="end"
                                    class="min-w-40"
                                >
                                    {#if variable.value === null}
                                        <MenuItem onclick={onraw}>
                                            Edit in manifests
                                        </MenuItem>
                                    {:else}
                                        {@const value =
                                            variable.value}
                                        <MenuItem
                                            onclick={() => {
                                                error = "";
                                                editValue = value;
                                                editing = variable;
                                            }}
                                        >
                                            Edit
                                        </MenuItem>
                                    {/if}
                                    <MenuItem
                                        variant="destructive"
                                        onclick={() => {
                                            error = "";
                                            removing = variable;
                                        }}
                                    >
                                        Delete
                                    </MenuItem>
                                </MenuPopup>
                            </Menu>
                        {/if}
                    {/snippet}
                </VariableRow>
            {:else}
                <li class="px-4 py-3 text-sm text-muted-foreground">
                    No variables match "{search.current}".
                </li>
            {/each}
        </ul>
    {/if}
</div>

{#if adding}
    <ManifestVariableDialog
        {containers}
        targets={references}
        projectId={resource.projectId}
        loading={referencesQuery.isPending}
        taken={(target, key) =>
            rows.some(
                (row) =>
                    row.kind === target.kind &&
                    row.workload === target.workload &&
                    row.container === target.container &&
                    row.key === key,
            )}
        pending={saving}
        {error}
        onsubmit={async (target, key, value) => {
            if (
                await save((spec) =>
                    setManifestEnvironment(
                        spec,
                        target.kind,
                        target.workload,
                        target.container,
                        key,
                        value,
                    ),
                )
            )
                adding = false;
        }}
        onclose={() => (adding = false)}
    />
{/if}

{#if removing}
    {@const row = removing}
    <ConfirmDialog
        bind:open={
            () => removing !== undefined,
            (open) => {
                if (!open) removing = undefined;
            }
        }
        title="Delete {row.key}?"
        description="It is removed from {row.workload}'s manifest draft. Deploy the resource to apply it."
        confirmLabel="Delete"
        pending={saving}
        {error}
        onconfirm={async () => {
            if (await saveRow(row, undefined)) removing = undefined;
        }}
    />
{/if}
