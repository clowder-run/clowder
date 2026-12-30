<script lang="ts">
    import ConfirmDialog from "$lib/components/settings/confirm-dialog.svelte";
    import CodeEditor from "$lib/components/shared/code-editor.svelte";
    import ReferenceInput from "$lib/components/variables/reference-input.svelte";
    import {
        displayReferences,
        hasReference,
    } from "$lib/components/variables/reference-options";
    import VariableReferencePicker from "$lib/components/variables/variable-reference-picker.svelte";
    import {
        Alert,
        AlertAction,
        AlertDescription,
    } from "$lib/components/ui/alert";
    import { Button } from "$lib/components/ui/button";
    import {
        Dialog,
        DialogContent,
        DialogDescription,
        DialogFooter,
        DialogHeader,
        DialogTitle,
    } from "$lib/components/ui/dialog";
    import { Input } from "$lib/components/ui/input";
    import {
        Menu,
        MenuItem,
        MenuPopup,
        MenuTrigger,
    } from "$lib/components/ui/menu";
    import { Skeleton } from "$lib/components/ui/skeleton";
    import { client, orpc, queryClient } from "$lib/api/orpc";
    import Braces from "$lib/lunicons/CodeBracesIcon.svelte";
    import Check from "$lib/lunicons/CheckIcon.svelte";
    import Database from "$lib/lunicons/DatabaseIcon.svelte";
    import ChevronRight from "$lib/lunicons/ChevronRightIcon.svelte";
    import EllipsisVertical from "$lib/lunicons/MoreVerticalIcon.svelte";
    import FileCode from "$lib/lunicons/FileCodeIcon.svelte";
    import Link2 from "$lib/lunicons/Link2Icon.svelte";
    import Plus from "$lib/lunicons/PlusIcon.svelte";
    import X from "$lib/lunicons/XIcon.svelte";
    import type { EditorView } from "@codemirror/view";
    import { tick } from "svelte";
    import { createQuery } from "@tanstack/svelte-query";
    import {
        parseAsBoolean,
        parseAsString,
        useQueryState,
    } from "nuqs-svelte";
    import * as v from "valibot";
    import {
        VariableHeader,
        VariableRow,
        VariableValue,
    } from "$lib/components/ui/variable";
    import {
        missingEnvLines,
        parseEnvLines,
        parsePastedVariables,
        removeEnvVariable,
        setEnvVariable,
    } from "@clowder/config/env-lines";
    import {
        applyComposeSections,
        composeEnvironment,
        composeEnvironmentSections,
        needsVariable,
        setComposeEnvironment,
        splitRawEnvironment,
        composeServiceNames,
    } from "./compose-environment";
    import type { CanvasResource } from "../graph";

    let { resource }: { resource: CanvasResource } = $props();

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

    // Until the project loads, nothing is editable, so a managed resource never flashes its edit controls.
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

    const envSchema = v.fallback(
        v.object({ env: v.fallback(v.string(), "") }),
        { env: "" },
    );

    const env = $derived(
        v.parse(envSchema, resourceQuery.data?.settings).env,
    );

    // Encrypted with another APP_SECRET, or damaged: the server still has them, but can't read them.
    const unreadableSchema = v.object({
        env: v.object({ unreadable: v.string() }),
    });

    const unreadable = $derived(
        v.is(unreadableSchema, resourceQuery.data?.settings),
    );

    // Set while asking whether to replace unreadable Variables; answers the save waiting on it.
    let answerReplace = $state<(replace: boolean) => void>();

    async function confirmReplace() {
        const replace = await new Promise<boolean>((resolve) => {
            answerReplace = resolve;
        });

        answerReplace = undefined;

        return replace;
    }

    const variables = $derived(parseEnvLines(env));

    const names = $derived(
        new Map(references.map((target) => [target.id, target.name])),
    );

    // Railway's variable search, kept in the URL like the open tab.
    const search = useQueryState(
        "variableSearch",
        parseAsString.withOptions({ shallow: true, scroll: false }),
    );

    const needle = $derived(
        search.current?.trim().toLowerCase() ?? "",
    );

    // Compose `environment` wins over Variables at deploy, so these are edited in the Compose file itself.
    const composeVariables = $derived(
        composeEnvironment(resourceQuery.data?.draftSpec ?? ""),
    );

    const composeServices = $derived(
        new Set(composeVariables.map((variable) => variable.service)),
    );

    type Row = {
        id: string;
        key: string;
        value: string;
        service?: string;
    };

    const rows = $derived<Row[]>([
        ...variables.map(({ key, value }) => ({
            id: key,
            key,
            value,
        })),
        ...composeVariables.map(({ service, key, value }) => ({
            id: `compose:${service}/${key}`,
            key,
            value,
            service,
        })),
    ]);

    const shown = $derived(
        rows.filter((row) => row.key.toLowerCase().includes(needle)),
    );

    const systemQuery = createQuery(() =>
        orpc.resources.listSystemVariables.queryOptions({ input }),
    );

    // A same-named user variable overrides a built-in; it already has its own row above.
    const systemVariables = $derived(
        (systemQuery.data ?? []).filter(
            (variable) =>
                !variables.some((own) => own.key === variable.key) &&
                variable.key.toLowerCase().includes(needle),
        ),
    );

    // Railway's collapsed "variables added by Railway", open state kept in the URL.
    const systemOpen = useQueryState(
        "systemVariables",
        parseAsBoolean
            .withDefault(false)
            .withOptions({ shallow: true, scroll: false }),
    );

    let revealed = $state(new Set<string>());

    function toggle(key: string) {
        const next = new Set(revealed);

        if (!next.delete(key)) next.add(key);

        revealed = next;
    }

    let saving = $state(false);

    let error = $state("");

    // Railway's inline add row, shown in place of the header.
    let adding = $state(false);

    let newKey = $state("");

    let newValue = $state("");

    const keyPattern = /^[A-Za-z_][\w.-]*$/u;

    const validKey = $derived(keyPattern.test(newKey.trim()));

    const keyTaken = $derived(
        variables.some((variable) => variable.key === newKey.trim()),
    );

    // The row whose value is being edited in place.
    let editing = $state<Row>();

    let editValue = $state("");

    let removing = $state<Row>();

    let rawOpen = $state(false);

    let rawText = $state("");

    // What the raw editor opened with, so an untouched file can't be saved.
    let rawInitial = $state("");

    // The Variables and Compose draft the raw editor opened from. Saving applies the edits to these
    // and refuses if either changed meanwhile, instead of overwriting a teammate's change.
    let rawEnv = "";

    let rawCompose: string | null = null;

    /** The raw editor's text: the Variables, then the Compose services' sections, if any. */
    function rawFile(variables: string, sections: string) {
        return sections
            ? `${variables.trimEnd()}${variables.trim() ? "\n\n" : ""}${sections}\n`
            : variables;
    }

    // The Variables .env, then each Compose service's `environment` under a `# [service]` header.
    // `added` is put below the Variables without being saved.
    function openRaw(added = "") {
        error = "";

        try {
            rawEnv = env;
            rawCompose = resourceQuery.data?.draftSpec ?? null;

            const sections = composeEnvironmentSections(
                rawCompose ?? "",
            );

            rawInitial = rawFile(env, sections);
            rawText = added
                ? rawFile(
                      `${env.trimEnd()}${env.trim() ? "\n\n" : ""}${added}\n`,
                      sections,
                  )
                : rawInitial;
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not open the raw editor.";

            return;
        }

        rawOpen = true;
    }

    let importing = $state(false);

    // Its values are placeholders, so they open in the editor to be filled in, and nothing is saved yet.
    async function importExample() {
        importing = true;
        error = "";

        try {
            const example =
                await client.resources.getEnvExample(input);

            const added = missingEnvLines(
                example?.content ?? "",
                new Set(
                    rows
                        // A Compose value that reads its own variable still needs one.
                        .filter(
                            ({ key, value, service }) =>
                                !service ||
                                !needsVariable(value, key),
                        )
                        .map(({ key }) => key),
                ),
            );

            if (added) openRaw(added);
            else
                error = example
                    ? `Every variable in ${example.file} is already set.`
                    : "The repository has no .env.example, beside this resource's source or at its root.";
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not read the repository.";
        } finally {
            importing = false;
        }
    }

    async function saveRaw() {
        let split;

        try {
            split = splitRawEnvironment(
                rawText,
                composeServiceNames(rawCompose ?? ""),
            );
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not read the raw editor.";

            return;
        }

        const { env: nextEnv, sections } = split;

        let spec: string;

        let current;

        try {
            spec = applyComposeSections(rawCompose ?? "", sections);

            // Check both before writing either, so a conflict saves nothing.
            current = await queryClient.fetchQuery(
                orpc.resources.getResource.queryOptions({
                    input,
                    staleTime: 0,
                }),
            );
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not save.";

            return;
        }

        if (
            v.parse(envSchema, current.settings).env !== rawEnv ||
            current.draftSpec !== rawCompose
        ) {
            error =
                "These Variables changed while you were editing. Copy your edits, reopen the editor and try again.";

            return;
        }

        const envSaved =
            (!unreadable && nextEnv.trimEnd() === rawEnv.trimEnd()) ||
            (await save(() => nextEnv, rawEnv));

        if (envSaved && (await saveCompose(() => spec, rawCompose)))
            rawOpen = false;
    }

    let rawView = $state<EditorView>();

    // Every write starts from the freshest saved file, so it only changes what was edited.
    // With `expected`, the server refuses the write if the saved Variables are no longer that.
    async function save(
        next: (current: string) => string,
        expected?: string,
    ) {
        saving = true;
        error = "";

        try {
            const current = await queryClient.fetchQuery(
                orpc.resources.getResource.queryOptions({
                    input,
                    staleTime: 0,
                }),
            );

            if (
                v.is(unreadableSchema, current.settings) &&
                !(await confirmReplace())
            )
                return false;

            const updated = await client.resources.updateVariables({
                ...input,
                env: next(v.parse(envSchema, current.settings).env),
                expectedEnv: expected,
            });

            queryClient.setQueryData(
                orpc.resources.getResource.queryKey({ input }),
                updated,
            );
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.listResources.key(),
            });
            void queryClient.invalidateQueries({
                queryKey: orpc.resources.getProjectGraph.key(),
            });

            return true;
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not save.";

            return false;
        } finally {
            saving = false;
        }
    }

    // Compose edits rewrite their entries in the freshest saved Compose file, or in `base`, the
    // draft an edit started from: then the server refuses the write if the draft is no longer that.
    async function saveCompose(
        next: (current: string) => string,
        base?: string | null,
    ) {
        saving = true;
        error = "";

        try {
            const current = await queryClient.fetchQuery(
                orpc.resources.getResource.queryOptions({
                    input,
                    staleTime: 0,
                }),
            );

            const expectedSpec =
                base === undefined ? current.draftSpec : base;

            const from = expectedSpec ?? "";
            const spec = next(from);

            if (spec === from) return true;

            const updated = await client.resources.updateComposeSpec({
                ...input,
                spec,
                expectedSpec,
                expectedSource: current.gitSource
                    ? {
                          connectionId: current.gitConnectionId,
                          ...current.gitSource,
                      }
                    : null,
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
                    : "Unable to update the Compose file.";

            return false;
        } finally {
            saving = false;
        }
    }

    function saveRow(row: Row, value?: string) {
        if (row.service !== undefined)
            return saveCompose((current) =>
                setComposeEnvironment(
                    current,
                    row.service ?? "",
                    row.key,
                    value,
                ),
            );

        return save((current) =>
            value === undefined
                ? removeEnvVariable(current, row.key)
                : setEnvVariable(current, row.key, value),
        );
    }

    function startAdding() {
        newKey = "";
        newValue = "";
        error = "";
        editing = undefined;
        adding = true;
    }

    async function add() {
        if (!validKey || keyTaken || saving) return;

        const key = newKey.trim();

        const value = newValue;

        if (
            await save((current) =>
                setEnvVariable(current, key, value),
            )
        )
            adding = false;
    }

    // Pasting `KEY=value` or `KEY: value` fills both fields; several lines add them all at once.
    async function pasteKey(event: ClipboardEvent) {
        const pasted = parsePastedVariables(
            event.clipboardData?.getData("text") ?? "",
        );

        if (!pasted.length || newKey.trim() || saving) return;

        event.preventDefault();

        const [only] = pasted;

        // The value field holds one line and drops single quotes, so a multi-line or single-quoted
        // value is saved like several variables are.
        if (
            pasted.length === 1 &&
            only &&
            !only.value.includes("\n") &&
            only.quote !== "'"
        ) {
            newKey = only.key;
            newValue = only.value;

            return;
        }

        const invalid = pasted.filter(
            ({ key }) => !keyPattern.test(key),
        );

        const taken = pasted.filter(({ key }) =>
            variables.some((variable) => variable.key === key),
        );

        if (invalid.length || taken.length) {
            error = invalid.length
                ? `Invalid variable names: ${invalid.map(({ key }) => key).join(", ")}.`
                : `Already set, edit them from their rows instead: ${taken.map(({ key }) => key).join(", ")}.`;

            return;
        }

        if (
            await save((current) =>
                pasted.reduce(
                    (text, { key, value, quote }) =>
                        setEnvVariable(
                            text,
                            key,
                            value,
                            key,
                            quote === "'",
                        ),
                    current,
                ),
            )
        )
            adding = false;
    }

    // Railway's "Trying to connect a database?": shown while this project has a database and
    // nothing here references a resource yet, until dismissed for this resource.
    const dismissKey = $derived(
        `clowder:database-hint:${resource.id}`,
    );

    let hintDismissed = $state(false);

    $effect(() => {
        hintDismissed = localStorage.getItem(dismissKey) !== null;
    });

    const databaseHint = $derived(
        !readOnly &&
            !hintDismissed &&
            resource.type !== "database" &&
            references.some(
                (target) =>
                    target.type === "database" &&
                    target.projectId === resource.projectId,
            ) &&
            !variables.some((variable) =>
                hasReference(variable.value),
            ),
    );

    function dismissHint() {
        localStorage.setItem(dismissKey, "1");
        hintDismissed = true;
    }

    let valueInput = $state<ReferenceInput>();

    async function addReference() {
        startAdding();
        await tick();
        valueInput?.openPicker();
    }

    function startEditing(row: Row) {
        error = "";
        adding = false;
        editValue = row.value;
        editing = row;
    }

    async function update() {
        if (!editing || saving) return;

        if (await saveRow(editing, editValue)) editing = undefined;
    }

    function escapeTo(close: () => void) {
        return (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.stopPropagation();
                close();
            }
        };
    }
</script>

<div class="space-y-4">
    {#if adding}
        <form
            class="flex items-center gap-2 max-sm:flex-wrap"
            onsubmit={(event) => {
                event.preventDefault();
                void add();
            }}
        >
            <Input
                bind:value={newKey}
                onkeydown={escapeTo(() => (adding = false))}
                onpaste={(event) => void pasteKey(event)}
                placeholder="VARIABLE_NAME"
                aria-label="Variable name"
                class="min-w-0 flex-1 font-mono max-sm:basis-full"
                autocomplete="off"
                spellcheck={false}
                autofocus
            />
            <ReferenceInput
                bind:this={valueInput}
                bind:value={newValue}
                label="Variable value"
                targets={references}
                projectId={resource.projectId}
                loading={referencesQuery.isPending}
                onsubmit={() => void add()}
                onescape={() => (adding = false)}
            />
            <Button
                type="submit"
                loading={saving}
                disabled={saving || !validKey || keyTaken}
            >
                <Check class="size-4" aria-hidden="true" />
                Add
            </Button>
            <Button
                type="button"
                variant="outline"
                onclick={() => (adding = false)}
            >
                Cancel
            </Button>
        </form>
        {#if newKey.trim() && !validKey}
            <p class="text-xs text-destructive-foreground">
                Start with a letter or underscore; use letters,
                digits, _, . or -.
            </p>
        {:else if keyTaken}
            <p class="text-xs text-destructive-foreground">
                {newKey.trim()} already exists. Edit it from its row instead.
            </p>
        {/if}
    {:else}
        <VariableHeader
            count={rows.length}
            search={search.current}
            onsearch={(value) => void search.set(value)}
        >
            <!-- A preview whose branch lacks the file has no revision to read. -->
            {#if resource.gitRevision && resourceQuery.isSuccess && !readOnly && !unreadable}
                <Button
                    size="sm"
                    variant="ghost"
                    loading={importing}
                    onclick={importExample}
                >
                    <FileCode class="size-4" aria-hidden="true" />
                    Import .env.example
                </Button>
            {/if}
            <Button
                size="sm"
                variant="ghost"
                disabled={importing}
                onclick={() => openRaw()}
            >
                <Braces class="size-4" aria-hidden="true" />
                Raw editor
            </Button>
            {#if !readOnly}
                <Button
                    size="sm"
                    variant="outline"
                    onclick={startAdding}
                >
                    <Plus class="size-4" aria-hidden="true" />
                    New variable
                </Button>
            {/if}
        </VariableHeader>
    {/if}

    <div class="border-t"></div>

    {#if error && !removing && !rawOpen}
        <Alert variant="error">
            <AlertDescription>{error}</AlertDescription>
        </Alert>
    {/if}

    {#if unreadable}
        <Alert variant="error">
            <AlertDescription>
                These Variables can't be decrypted. Restore the
                APP_SECRET they were saved with, or replace them.
            </AlertDescription>
        </Alert>
    {/if}

    {#if databaseHint && !adding}
        <Alert variant="info">
            <Database aria-hidden="true" />
            <AlertDescription>
                <p>
                    Trying to connect a database?
                    <button
                        type="button"
                        class="underline underline-offset-2 hover:text-foreground"
                        onclick={() => void addReference()}
                    >
                        Add variable
                    </button>
                </p>
            </AlertDescription>
            <AlertAction>
                <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label="Dismiss"
                    onclick={dismissHint}
                >
                    <X class="size-4" aria-hidden="true" />
                </Button>
            </AlertAction>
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
    {:else if !rows.length}
        <p
            class="rounded-md border border-dashed px-4 py-8 text-center text-sm text-muted-foreground"
        >
            No variables yet. Add one, or paste a whole .env in the
            raw editor.
        </p>
    {:else}
        <ul>
            {#each shown as variable (variable.id)}
                {@const isReference = hasReference(variable.value)}
                {@const visible = revealed.has(variable.id)}
                <VariableRow
                    name={variable.key}
                    description={composeServices.size > 1
                        ? variable.service
                        : undefined}
                >
                    {#snippet icon()}
                        {#if variable.service !== undefined}
                            <span
                                class="flex"
                                title="Set in Compose ({variable.service})"
                            >
                                <FileCode
                                    class="size-4 text-muted-foreground"
                                    aria-label="Set in Compose"
                                />
                            </span>
                        {:else if isReference}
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
                    {#if editing?.id === variable.id}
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
                        <VariableValue
                            name={variable.key}
                            value={displayReferences(
                                variable.value,
                                names,
                            )}
                            {visible}
                            ontoggle={() => toggle(variable.id)}
                            oncopy={() =>
                                void navigator.clipboard.writeText(
                                    variable.value,
                                )}
                        />
                    {/if}
                    {#snippet menu()}
                        {#if editing?.id !== variable.id}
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
                                    {#if readOnly}
                                        <MenuItem
                                            onclick={() =>
                                                void navigator.clipboard.writeText(
                                                    variable.value,
                                                )}
                                        >
                                            Copy value
                                        </MenuItem>
                                    {:else}
                                        <MenuItem
                                            onclick={() =>
                                                startEditing(
                                                    variable,
                                                )}
                                        >
                                            Edit
                                        </MenuItem>
                                        <MenuItem
                                            variant="destructive"
                                            onclick={() => {
                                                error = "";
                                                removing = variable;
                                            }}
                                        >
                                            Delete
                                        </MenuItem>
                                    {/if}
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

    {#if systemVariables.length}
        <div class="border-t"></div>
        <!-- Railway's "variables added by Railway": built-ins, read-only, collapsed by default. -->
        <section>
            <button
                type="button"
                class="flex items-center gap-2 text-sm text-muted-foreground transition-colors hover:text-foreground aria-expanded:text-foreground"
                aria-expanded={systemOpen.current}
                onclick={() =>
                    void systemOpen.set(!systemOpen.current)}
            >
                <ChevronRight
                    class={[
                        "size-4 transition-transform",
                        systemOpen.current && "rotate-90",
                    ]}
                    aria-hidden="true"
                />
                {systemVariables.length}
                {systemVariables.length === 1
                    ? "variable"
                    : "variables"}
                added by Clowder
            </button>

            {#if systemOpen.current}
                <p class="mt-4 px-4 text-sm text-muted-foreground">
                    Clowder sets these in every service's environment.
                    Use them as
                    <code class="font-mono">${"{NAME}"}</code>
                    in Compose and Variables, or reference them from other
                    resources. Set a variable with the same name to override
                    one.
                </p>
                <ul class="mt-3">
                    {#each systemVariables as variable (variable.key)}
                        <VariableRow
                            name={variable.key}
                            description={variable.description}
                        >
                            <VariableValue
                                name={variable.key}
                                value={variable.value}
                                visible={revealed.has(variable.key)}
                                ontoggle={() => toggle(variable.key)}
                                oncopy={() =>
                                    void navigator.clipboard.writeText(
                                        variable.value,
                                    )}
                            />
                            {#snippet menu()}
                                <!-- Railway's "Reference": copies the interpolation to paste into Compose or Variables. -->
                                <Button
                                    size="xs"
                                    variant="outline"
                                    class="text-muted-foreground"
                                    onclick={() =>
                                        void navigator.clipboard.writeText(
                                            `\${${variable.key}}`,
                                        )}
                                >
                                    Reference
                                </Button>
                            {/snippet}
                        </VariableRow>
                    {/each}
                </ul>
            {/if}
        </section>
    {/if}
</div>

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
        description={row.service === undefined
            ? "It is removed from the draft. Deploy the resource to apply it."
            : "It is removed from the Compose file's draft. Deploy the resource to apply it."}
        confirmLabel="Delete"
        pending={saving}
        {error}
        onconfirm={async () => {
            if (await saveRow(row)) removing = undefined;
        }}
    />
{/if}

<!-- Railway's raw editor: the whole file at once, references included. -->
<Dialog bind:open={rawOpen}>
    <DialogContent class="max-w-3xl">
        <DialogHeader>
            <DialogTitle>Raw editor</DialogTitle>
            <DialogDescription>
                Edit the .env file directly; Compose variables sit
                under their
                {"# [service]"} header. Type {"{{"} to reference another
                resource's variable.
            </DialogDescription>
        </DialogHeader>
        <div
            class="raw-env mx-6 h-[60dvh] overflow-hidden rounded-md border"
        >
            <CodeEditor
                bind:value={rawText}
                bind:view={rawView}
                language="env"
                label="Environment variables (.env)"
                {readOnly}
            />
            {#if !readOnly}
                <VariableReferencePicker
                    view={rawView}
                    targets={references}
                    projectId={resource.projectId}
                    loading={referencesQuery.isPending}
                    error={referencesQuery.error?.message}
                />
            {/if}
        </div>
        {#if error}
            <Alert variant="error" class="mx-6">
                <AlertDescription>{error}</AlertDescription>
            </Alert>
        {/if}
        <DialogFooter>
            <Button
                variant="outline"
                onclick={() => (rawOpen = false)}
            >
                Cancel
            </Button>
            {#if !readOnly}
                <Button
                    loading={saving}
                    disabled={saving ||
                        (rawText === rawInitial && !unreadable)}
                    onclick={saveRaw}
                >
                    Update variables
                </Button>
            {/if}
        </DialogFooter>
    </DialogContent>
</Dialog>

<ConfirmDialog
    bind:open={
        () => answerReplace !== undefined,
        (open) => {
            if (!open) answerReplace?.(false);
        }
    }
    title="Replace all Variables?"
    description="The saved ones can't be decrypted and are lost for good, even if you restore the APP_SECRET they were saved with."
    confirmLabel="Replace variables"
    onconfirm={() => answerReplace?.(true)}
/>

<style>
    .raw-env > :global(div),
    .raw-env :global(.cm-editor) {
        height: 100%;
    }

    .raw-env :global(.cm-scroller) {
        height: 100%;
        max-height: none;
    }
</style>
