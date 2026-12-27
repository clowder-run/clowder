<script lang="ts">
    import { goto } from "$app/navigation";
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
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import Info from "$lib/lunicons/InfoIcon.svelte";
    import {
        createMutation,
        createQuery,
    } from "@tanstack/svelte-query";
    import { SvelteSet } from "svelte/reactivity";

    let {
        open = $bindable(false),
        clusterId,
        namespaces,
    }: {
        open?: boolean;
        clusterId: string;
        /** The namespaces the cluster is limited to, or null when it reaches them all. */
        namespaces: string[] | null;
    } = $props();

    // The API takes this many at once.
    const MAX_SELECTED = 50;

    const NEW_PROJECT = "new";

    const workloadsQuery = createQuery(() =>
        orpc.cluster.listWorkloads.queryOptions({
            input: { clusterId },
            enabled: open,
        }),
    );

    const projectsQuery = createQuery(() =>
        orpc.projects.listProjects.queryOptions({ enabled: open }),
    );

    // A limited cluster's new project takes one of its free namespaces.
    const namespacesQuery = createQuery(() =>
        orpc.cluster.listNamespaces.queryOptions({
            input: { clusterId },
            enabled: open && namespaces !== null,
        }),
    );

    const projects = $derived(
        (projectsQuery.data ?? []).filter(
            (project) => project.clusterId === clusterId,
        ),
    );

    const freeNamespaces = $derived(
        (namespacesQuery.data ?? []).flatMap((namespace) =>
            namespace.usedBy ? [] : [namespace.name],
        ),
    );

    let search = $state("");

    let projectId = $state(NEW_PROJECT);

    let projectName = $state("Other");

    let projectNamespace = $state("");

    const selected = new SvelteSet<string>();

    const key = (workload: {
        namespace: string;
        kind: string;
        name: string;
    }) => `${workload.namespace}/${workload.kind}/${workload.name}`;

    const matching = $derived(
        (workloadsQuery.data ?? []).filter((workload) => {
            const query = search.trim().toLowerCase();

            return (
                !query ||
                [
                    workload.namespace,
                    workload.name,
                    ...workload.images,
                ].some((text) => text.toLowerCase().includes(query))
            );
        }),
    );

    const groups = $derived([
        ...Map.groupBy(matching, (workload) => workload.namespace),
    ]);

    const importing = createMutation(() => ({
        mutationFn: async () => {
            let target = projectId;

            if (target === NEW_PROJECT) {
                target = (
                    await client.projects.createProject({
                        name: projectName.trim(),
                        clusterId,
                        namespace:
                            namespaces === null
                                ? undefined
                                : projectNamespace,
                    })
                ).id;

                // If the import fails, a retry imports into this project instead of making another.
                projectId = target;
                await queryClient.invalidateQueries({
                    queryKey: orpc.projects.key(),
                });
            }

            const workloads = (workloadsQuery.data ?? []).flatMap(
                ({ namespace, kind, name }) =>
                    selected.has(key({ namespace, kind, name }))
                        ? [{ namespace, kind, name }]
                        : [],
            );

            // The API takes 50 at a time, and skips the ones a failed try already imported.
            for (let from = 0; from < workloads.length; from += 50)
                await client.resources.importWorkloads({
                    projectId: target,
                    workloads: workloads.slice(from, from + 50),
                });

            return target;
        },
        onSuccess: async (target) => {
            await queryClient.invalidateQueries({
                queryKey: orpc.projects.key(),
            });
            await queryClient.invalidateQueries({
                queryKey: orpc.cluster.listWorkloads.key(),
            });
            open = false;
            await goto(`/projects/${target}/canvas`);
        },
    }));

    const canSubmit = $derived(
        selected.size > 0 &&
            !importing.isPending &&
            (projectId !== NEW_PROJECT ||
                (projectName.trim().length > 0 &&
                    (namespaces === null ||
                        projectNamespace !== ""))),
    );

    function toggle(workloadKey: string, checked: boolean) {
        if (!checked) selected.delete(workloadKey);
        else if (selected.size < MAX_SELECTED)
            selected.add(workloadKey);
    }

    function submit(event: SubmitEvent) {
        event.preventDefault();

        if (canSubmit) importing.mutate();
    }
</script>

<Dialog bind:open>
    <DialogContent class="max-w-3xl">
        <DialogHeader>
            <DialogTitle>Import workloads</DialogTitle>
            <DialogDescription>
                Pick workloads Clowder didn't deploy to show them on a
                project's canvas. Clowder only reads them, and never
                changes or deletes them.
            </DialogDescription>
        </DialogHeader>
        <DialogPanel>
            <form
                id="import-workloads-form"
                class="space-y-4"
                onsubmit={submit}
            >
                <Input
                    type="search"
                    placeholder="Search by namespace, name or image"
                    aria-label="Search workloads"
                    bind:value={search}
                />
                {#if workloadsQuery.isPending}
                    <Skeleton loading label="Loading workloads">
                        <div class="h-64 rounded-xl border"></div>
                    </Skeleton>
                {:else if workloadsQuery.isError}
                    <Alert variant="error">
                        <Info aria-hidden="true" />
                        <AlertDescription>
                            {workloadsQuery.error.message}
                        </AlertDescription>
                    </Alert>
                {:else if groups.length === 0}
                    <p class="text-sm text-muted-foreground">
                        {search
                            ? "No workload matches."
                            : "There are no workloads to import. Clowder leaves out its own namespace and the cluster's system ones."}
                    </p>
                {:else}
                    <div
                        class="max-h-80 space-y-4 overflow-y-auto rounded-xl border bg-background p-3"
                    >
                        {#each groups as [namespace, workloads] (namespace)}
                            <fieldset class="space-y-1">
                                <legend
                                    class="mb-1 font-mono text-xs text-muted-foreground"
                                >
                                    {namespace}
                                </legend>
                                {#each workloads as workload (key(workload))}
                                    <label
                                        class="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-muted"
                                    >
                                        <Checkbox
                                            checked={selected.has(
                                                key(workload),
                                            )}
                                            disabled={workload.importedInto !==
                                                null ||
                                                importing.isPending}
                                            onCheckedChange={(
                                                checked,
                                            ) =>
                                                toggle(
                                                    key(workload),
                                                    checked === true,
                                                )}
                                        />
                                        <span class="min-w-0 flex-1">
                                            <span class="font-mono">
                                                {workload.name}
                                            </span>
                                            <span
                                                class="block truncate text-xs text-muted-foreground"
                                            >
                                                {workload.kind} ·
                                                {workload.images.join(
                                                    ", ",
                                                )}
                                            </span>
                                        </span>
                                        <span
                                            class="shrink-0 text-xs text-muted-foreground tabular-nums"
                                        >
                                            {#if workload.importedInto}
                                                In {workload
                                                    .importedInto
                                                    .project}
                                            {:else if workload.schedule}
                                                {workload.schedule}
                                            {:else}
                                                {workload.ready}/{workload.desired}
                                                ready
                                            {/if}
                                        </span>
                                    </label>
                                {/each}
                            </fieldset>
                        {/each}
                    </div>
                {/if}

                <Field>
                    <Label for="import-workloads-project" required>
                        Project
                    </Label>
                    <Select
                        value={projectId}
                        items={[
                            {
                                value: NEW_PROJECT,
                                label: "New project",
                            },
                            ...projects.map((project) => ({
                                value: project.id,
                                label: project.name,
                            })),
                        ]}
                        disabled={projectsQuery.isPending ||
                            importing.isPending}
                        onValueChange={(value) =>
                            (projectId = value ?? NEW_PROJECT)}
                    >
                        <SelectTrigger id="import-workloads-project">
                            <SelectValue
                                placeholder="Choose a project"
                            />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem
                                value={NEW_PROJECT}
                                label="New project"
                            />
                            {#each projects as project (project.id)}
                                <SelectItem
                                    value={project.id}
                                    label={project.name}
                                />
                            {/each}
                        </SelectContent>
                    </Select>
                </Field>

                {#if projectId === NEW_PROJECT}
                    <Field>
                        <Label for="import-workloads-name" required>
                            Name
                        </Label>
                        <Input
                            id="import-workloads-name"
                            bind:value={projectName}
                            maxlength={100}
                            disabled={importing.isPending}
                        />
                    </Field>
                    {#if namespaces !== null}
                        <Field>
                            <Label
                                for="import-workloads-namespace"
                                required
                            >
                                Namespace
                            </Label>
                            {#if freeNamespaces.length === 0 && !namespacesQuery.isPending}
                                <p
                                    class="text-sm text-muted-foreground"
                                >
                                    Every namespace this cluster may
                                    use holds a project already. Pick
                                    an existing project instead.
                                </p>
                            {:else}
                                <Select
                                    value={projectNamespace || null}
                                    items={freeNamespaces.map(
                                        (name) => ({
                                            value: name,
                                            label: name,
                                        }),
                                    )}
                                    disabled={importing.isPending}
                                    onValueChange={(value) =>
                                        (projectNamespace =
                                            value ?? "")}
                                >
                                    <SelectTrigger
                                        id="import-workloads-namespace"
                                    >
                                        <SelectValue
                                            placeholder="Choose a namespace"
                                        />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {#each freeNamespaces as name (name)}
                                            <SelectItem
                                                value={name}
                                                label={name}
                                            />
                                        {/each}
                                    </SelectContent>
                                </Select>
                            {/if}
                        </Field>
                    {/if}
                {/if}

                {#if importing.isError}
                    <Alert variant="error">
                        <Info aria-hidden="true" />
                        <AlertDescription>
                            {importing.error.message}
                        </AlertDescription>
                    </Alert>
                {/if}
            </form>
        </DialogPanel>
        <DialogFooter>
            <Button
                type="submit"
                form="import-workloads-form"
                loading={importing.isPending}
                disabled={!canSubmit}
            >
                {selected.size === 1
                    ? "Import 1 workload"
                    : `Import ${selected.size} workloads`}
            </Button>
        </DialogFooter>
    </DialogContent>
</Dialog>
