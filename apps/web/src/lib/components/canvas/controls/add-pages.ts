// Apart from add-palette-entries.ts, so that the canvas doesn't load YAML to read its URL.
export const addPages = [
    "root",
    "git",
    "database",
    "template",
    "docker",
    "bucket",
    "volume",
    "config",
] as const;

export type AddPage = (typeof addPages)[number];
