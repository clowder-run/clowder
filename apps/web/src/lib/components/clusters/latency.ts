/**
 * Labels for the heatmap's narrow axes. Long names lose the start they all share, so what tells them
 * apart fits: `ubuntu-4gb-fsn1-1` and `ubuntu-8gb-hel1-1` become `4gb-fsn1-1` and `8gb-hel1-1`.
 */
export function axisLabels(names: string[]) {
    const [first = "", ...others] = names;

    if (names.every((name) => name.length <= 12)) return names;

    let shared = 0;

    while (shared < first.length && others.every((name) => name[shared] === first[shared]))
        shared++;

    // Back to the last separator, so no label starts in the middle of a word.
    const start = first.slice(0, shared).search(/[^-_.]*$/u);

    return names.map((name) => name.slice(start) || name);
}
