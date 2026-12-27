<script lang="ts">
    import { minimalSetup } from "codemirror";
    import { EditorState, Prec } from "@codemirror/state";
    import {
        EditorView,
        keymap,
        placeholder,
    } from "@codemirror/view";
    import Braces from "$lib/lunicons/CodeBracesIcon.svelte";
    import { onMount } from "svelte";
    import VariableReferencePicker from "./variable-reference-picker.svelte";
    import type { ReferenceTarget } from "./reference-options";

    let {
        value = $bindable(""),
        label,
        targets,
        projectId,
        loading = false,
        autofocus = false,
        onsubmit,
        onescape,
    }: {
        value?: string;
        label: string;
        targets: ReferenceTarget[];
        projectId: string;
        loading?: boolean;
        autofocus?: boolean;
        onsubmit: () => void;
        onescape: () => void;
    } = $props();

    let container: HTMLDivElement;

    let view = $state<EditorView>();

    onMount(() => {
        const editor = new EditorView({
            parent: container,
            state: EditorState.create({
                doc: value,
                extensions: [
                    minimalSetup,
                    // A variable value is one line: pasted newlines are dropped, anything else with one is refused.
                    EditorView.clipboardInputFilter.of((text) =>
                        text.replaceAll(/\r?\n/gu, ""),
                    ),
                    EditorState.transactionFilter.of((transaction) =>
                        transaction.newDoc.lines > 1
                            ? []
                            : transaction,
                    ),
                    Prec.highest(
                        keymap.of([
                            {
                                key: "Enter",
                                run: () => (onsubmit(), true),
                            },
                            {
                                key: "Escape",
                                run: () => (onescape(), true),
                            },
                        ]),
                    ),
                    placeholder(
                        "VALUE, or type {{ to reference a variable",
                    ),
                    EditorView.contentAttributes.of({
                        "aria-label": label,
                        spellcheck: "false",
                    }),
                    EditorView.updateListener.of((update) => {
                        if (update.docChanged)
                            value = update.state.doc.toString();
                    }),
                    EditorView.theme({
                        "&": { fontSize: "inherit" },
                        "&.cm-focused": { outline: "none" },
                        ".cm-scroller": {
                            fontFamily: "var(--font-mono)",
                            // Like mono inputs (app.css): no `..` ligature that reads as ` .`.
                            fontFeatureSettings:
                                'var(--font-mono--font-feature-settings), "calt" 0',
                            lineHeight: "1.875rem",
                            overflowY: "hidden",
                        },
                        ".cm-content": { padding: "0" },
                        ".cm-line": { padding: "0 11px" },
                        ".cm-cursor": {
                            borderLeftColor: "var(--foreground)",
                        },
                    }),
                ],
            }),
        });

        view = editor;

        if (autofocus) editor.focus();

        return () => editor.destroy();
    });

    // A value set from outside, like a pasted `KEY=value`, replaces what the editor shows.
    $effect(() => {
        if (view && value !== view.state.doc.toString())
            view.dispatch({
                changes: {
                    from: 0,
                    to: view.state.doc.length,
                    insert: value,
                },
            });
    });

    let picker: VariableReferencePicker;

    // The picked reference replaces the selection, or lands at the cursor.
    export function openPicker() {
        if (!view) return;
        const { from, to } = view.state.selection.main;

        picker.openAt(from, to);
    }
</script>

<div
    class="relative flex w-full min-w-0 flex-1 items-center rounded-lg border border-input bg-background text-base shadow-xs/5 ring-ring/24 transition-shadow has-[.cm-focused]:border-ring has-[.cm-focused]:ring-[3px] sm:text-sm dark:bg-input/32"
>
    <div bind:this={container} class="min-w-0 flex-1"></div>
    <button
        type="button"
        class="mr-1 flex size-6 shrink-0 items-center justify-center rounded-md border text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        aria-label="Reference another resource's variable"
        onclick={openPicker}
    >
        <Braces class="size-3.5" aria-hidden="true" />
    </button>
</div>
<VariableReferencePicker
    bind:this={picker}
    {view}
    {targets}
    {projectId}
    {loading}
/>
