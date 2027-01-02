import { indentWithTab } from "@codemirror/commands";
import { yaml } from "@codemirror/lang-yaml";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, RangeSetBuilder, StateField } from "@codemirror/state";
import { Decoration, EditorView, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { minimalSetup } from "codemirror";
import { parseDocument } from "yaml";

export type CodeEditorLanguage = "yaml" | "env" | "text";

export interface CodeEditorHandle {
    view: EditorView;
    setReadOnly: (locked: boolean) => void;
    setValue: (next: string) => void;
    destroy: () => void;
}

function editabilityExtensions(locked: boolean) {
    return [
        EditorState.readOnly.of(locked),
        EditorView.editable.of(!locked),
        EditorView.contentAttributes.of({
            "aria-readonly": String(locked),
            tabindex: "0",
        }),
        // Read-only editors stay focusable for selecting, but a caret would suggest typing works.
        locked
            ? EditorView.theme({
                  ".cm-cursorLayer": { display: "none" },
              })
            : [],
    ];
}

function envDecorations(state: EditorState) {
    const ranges = new RangeSetBuilder<Decoration>();
    const mark = Decoration.mark({ class: "cm-env-value" });
    let quote = "";

    for (let n = 1; n <= state.doc.lines; n++) {
        const line = state.doc.line(n);
        let start = 0;
        let scan = 0;

        if (!quote) {
            const assignment = /^\s*(?:export\s+)?[A-Za-z_][A-Za-z0-9_.-]*\s*=/.exec(line.text);

            if (!assignment) continue;
            start = assignment[0].length;
            scan = start;

            while (/\s/.test(line.text[scan] ?? "") && scan < line.text.length) scan++;
            const first = line.text[scan];

            if (first === '"' || first === "'" || first === "`") {
                quote = first;
                scan++;
            }
        }

        // Continuation lines belong to the quoted value, even when they resemble assignments.
        if (start < line.length) ranges.add(line.from + start, line.to, mark);

        if (quote) {
            let escaped = false;

            for (; scan < line.text.length; scan++) {
                const char = line.text[scan];

                if (escaped) escaped = false;
                else if (char === "\\") escaped = true;
                else if (char === quote) {
                    quote = "";
                    break;
                }
            }
        }
    }

    return ranges.finish();
}

// Invalid YAML is left untouched so formatting never destroys work in progress.
function formatYaml(editor: EditorView) {
    const text = editor.state.doc.toString();
    const document = parseDocument(text);

    if (document.errors.length > 0) return;

    const formatted = document.toString({ indent: 2 });

    if (formatted === text) return;
    editor.dispatch({
        changes: { from: 0, to: text.length, insert: formatted },
    });
}

const envValues = StateField.define({
    create: envDecorations,
    update: (decorations, transaction) =>
        transaction.docChanged ? envDecorations(transaction.state) : decorations,
    provide: (field) => EditorView.decorations.from(field),
});

export function mountCodeEditor(
    container: HTMLDivElement,
    initialValue: string,
    language: CodeEditorLanguage,
    label: string,
    initialReadOnly: boolean,
    fill: boolean,
    onChange: (value: string) => void,
): CodeEditorHandle {
    let locked = initialReadOnly;
    const editability = new Compartment();

    const editor = new EditorView({
        parent: container,
        doc: initialValue,
        extensions: [
            minimalSetup,
            editability.of(editabilityExtensions(locked)),
            lineNumbers(),
            { yaml: [yaml(), keymap.of([indentWithTab])], env: envValues, text: [] }[language],
            syntaxHighlighting(
                HighlightStyle.define([
                    {
                        tag: tags.propertyName,
                        color: "color-mix(in srgb, var(--chart-1) 45%, var(--code-foreground))",
                    },
                    {
                        tag: tags.string,
                        color: "color-mix(in srgb, var(--chart-2) 60%, var(--code-foreground))",
                    },
                    {
                        tag: [tags.number, tags.bool, tags.null],
                        color: "color-mix(in srgb, var(--chart-3) 55%, var(--code-foreground))",
                    },
                    {
                        tag: [tags.keyword, tags.meta, tags.typeName],
                        color: "color-mix(in srgb, var(--chart-4) 45%, var(--code-foreground))",
                    },
                    {
                        tag: [tags.comment, tags.punctuation],
                        color: "var(--muted-foreground)",
                    },
                ]),
            ),
            EditorState.tabSize.of(2),
            EditorView.contentAttributes.of({
                "aria-label": label,
            }),
            EditorView.domEventHandlers({
                blur: (_event, current) => {
                    if (language === "yaml" && !locked) formatYaml(current);
                },
            }),
            EditorView.updateListener.of((update) => {
                if (update.docChanged) onChange(update.state.doc.toString());
            }),
            EditorView.theme({
                "&": {
                    backgroundColor: "transparent",
                    color: "var(--code-foreground)",
                    height: fill ? "100%" : "auto",
                },
                "&.cm-focused": { outline: "none" },
                ".cm-scroller": {
                    fontFamily: "var(--font-mono)",
                    // No ligatures: Chromium keeps their blank glyphs while typing, so `////` reads as `  //`.
                    fontFeatureSettings: 'var(--font-mono--font-feature-settings), "calt" 0',
                    fontSize: "13px",
                    lineHeight: "24px",
                    minHeight: fill ? "0" : "22rem",
                    maxHeight: fill ? "none" : "32rem",
                    overflow: "auto",
                },
                ".cm-content": {
                    padding: "16px 0",
                    caretColor: "var(--primary)",
                },
                ".cm-gutter": {
                    backgroundColor: "color-mix(in oklab, var(--card) 80%, transparent)",
                    backdropFilter: "blur(12px)",
                    WebkitBackdropFilter: "blur(12px)",
                },
                ".cm-gutters": {
                    backgroundColor: "transparent",
                    color: "var(--muted-foreground)",
                    borderRight: "1px solid var(--border)",
                },
                ".cm-cursor": {
                    borderLeftColor: "var(--primary)",
                },
                "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
                    backgroundColor: "color-mix(in srgb, var(--primary) 25%, transparent)",
                },
                ".cm-lineNumbers .cm-gutterElement": {
                    textAlign: "center",
                    padding: "0 8px",
                    minWidth: "32px",
                },
            }),
        ],
    });

    return {
        view: editor,
        setReadOnly(next: boolean) {
            locked = next;
            editor.dispatch({
                effects: editability.reconfigure(editabilityExtensions(next)),
            });
        },
        setValue(next: string) {
            if (next !== editor.state.doc.toString()) {
                editor.dispatch({
                    changes: { from: 0, to: editor.state.doc.length, insert: next },
                });
            }
        },
        destroy() {
            editor.destroy();
        },
    };
}
