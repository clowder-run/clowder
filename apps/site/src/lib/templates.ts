import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The templates of the latest release, written by release.yml once its images are out. The site
// builds from master, which can be ahead of what people install.
import releasedTemplates from "./released-templates.json";

function findTemplatesRoot(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url));

    for (let depth = 0; depth < 8; depth++) {
        const candidate = path.join(dir, "templates");

        if (existsSync(path.join(candidate, "postgresql", "manifest.json"))) return candidate;

        dir = path.dirname(dir);
    }

    throw new Error("Could not locate repository templates/ directory");
}

const templatesRoot = findTemplatesRoot();

interface RawManifest {
    name: string;
    description: string;
    type: "compose" | "database";
    engine?: string;
    icon?: string;
    tags?: string[];
    defaultVersion?: string;
    resources?: Record<string, { name: string; engine?: string }>;
}

/** One resource a template adds to the project: the app itself, or a database it comes with. */
export interface TemplatePart {
    key: string;
    name: string;
    engine?: string;
    compose: string;
    env: string;
}

export interface SiteTemplate {
    /** Not in the latest release yet. */
    upcoming: boolean;
    slug: string;
    name: string;
    description: string;
    type: "compose" | "database";
    engine?: string;
    tags: string[];
    versions: string[];
    defaultVersion: string;
    /** Its Kubernetes manifests, or empty when it has none. */
    kubernetes: string;
    logoFile: string;
    logoUrl: string;
    logoMime: string;
    logoPath: string;
    /** The app first, then what it comes with. */
    parts: TemplatePart[];
    githubUrl: string;
}

function compareVersions(a: string, b: string): number {
    return b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" });
}

function readIfExists(file: string): string {
    return existsSync(file) ? readFileSync(file, "utf8").trim() : "";
}

function loadTemplates(): SiteTemplate[] {
    const slugs = readdirSync(templatesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();

    return slugs.map((slug) => {
        const dir = path.join(templatesRoot, slug);

        // SAFETY: repository template manifests follow the documented manifest.json schema.
        const manifest = JSON.parse(
            readFileSync(path.join(dir, "manifest.json"), "utf8"),
        ) as RawManifest;

        const versionsDir = path.join(dir, "versions");

        const versions = existsSync(versionsDir)
            ? readdirSync(versionsDir, { withFileTypes: true })
                  .filter((entry) => entry.isDirectory())
                  .map((entry) => entry.name)
                  .sort(compareVersions)
            : [];

        const defaultVersion =
            manifest.defaultVersion && versions.includes(manifest.defaultVersion)
                ? manifest.defaultVersion
                : (versions[0] ?? "latest");

        const defaultDir = path.join(versionsDir, defaultVersion);

        // A logo is optional: without one, the site shows Clowder's.
        const logoPath =
            [path.join(dir, "logo.svg"), path.join(dir, "logo.png")].find(existsSync) ??
            path.join(templatesRoot, "../apps/site/public/favicon.svg");

        const ext = path.extname(logoPath);
        const logoFile = `${slug}${ext}`;

        const rawTags = manifest.tags ?? [];

        const tags =
            manifest.type === "database" && !rawTags.includes("database")
                ? ["database", ...rawTags]
                : rawTags;

        const parts: TemplatePart[] = [
            { key: slug, folder: "", name: manifest.name, engine: manifest.engine },
            ...Object.entries(manifest.resources ?? {}).map(([key, resource]) => ({
                key,
                folder: key,
                name: resource.name,
                engine: resource.engine,
            })),
        ].map(({ folder, ...part }) => ({
            ...part,
            compose: readIfExists(path.join(defaultDir, folder, "compose.yaml")),
            env: readIfExists(path.join(defaultDir, folder, ".env")),
        }));

        return {
            upcoming: !releasedTemplates.includes(slug),
            slug,
            name: manifest.name,
            description: manifest.description,
            type: manifest.type,
            engine: manifest.engine,
            tags,
            versions,
            defaultVersion,
            kubernetes: readIfExists(path.join(defaultDir, "k8s.yaml")),
            logoFile,
            logoUrl: `/templates/logos/${logoFile}`,
            logoMime: ext === ".svg" ? "image/svg+xml" : "image/png",
            logoPath,
            parts,
            githubUrl: `https://github.com/clowder-run/clowder/tree/master/templates/${slug}`,
        };
    });
}

export const templates: readonly SiteTemplate[] = loadTemplates();

const shelves = [
    { id: "media", name: "Media", tags: ["media", "downloads"] },
    { id: "databases", name: "Databases", tags: [] },
    { id: "files-and-notes", name: "Files and notes", tags: ["storage", "productivity"] },
    { id: "monitoring", name: "Monitoring and alerts", tags: ["observability", "notifications"] },
    { id: "development", name: "Development", tags: ["development"] },
    { id: "ai", name: "AI", tags: ["ai"] },
    {
        id: "websites",
        name: "Websites and customers",
        tags: ["cms", "analytics", "marketing", "support"],
    },
    {
        id: "auth-and-games",
        name: "Sign-in and game servers",
        tags: ["auth", "security", "gaming"],
    },
];

/** The shelf a template sits on: the first one with one of its tags. Only real databases are in Databases. */
function shelfOf(template: SiteTemplate): string {
    if (template.type === "database") return "databases";

    return (
        shelves.find((shelf) => shelf.tags.some((tag) => template.tags.includes(tag)))?.id ?? "more"
    );
}

/** The template list's sections. A template whose tags no shelf knows still shows up, under More. */
export const templateShelves = [...shelves, { id: "more", name: "More" }].map(({ id, name }) => ({
    id,
    name,
    templates: templates.filter((template) => shelfOf(template) === id),
}));

/** The template of the database a part runs. */
export const databaseTemplate = (part: TemplatePart) =>
    templates.find((template) => template.type === "database" && template.engine === part.engine);

/** What a row in a list of templates shows. */
export interface TemplateCard {
    slug: string;
    name: string;
    upcoming: boolean;
    description: string;
    logoUrl: string;
    /** Searched, but not shown. */
    keywords: string;
    /** The databases it comes with. */
    companions: { name: string; logoUrl: string }[];
}

export const templateCard = (template: SiteTemplate): TemplateCard => ({
    slug: template.slug,
    name: template.name,
    upcoming: template.upcoming,
    description: template.description,
    logoUrl: template.logoUrl,
    keywords: [...template.tags, template.kubernetes ? "kubernetes" : ""].join(" "),
    companions: template.parts.slice(1).flatMap((part) => {
        const database = databaseTemplate(part);

        return database ? [{ name: database.name, logoUrl: database.logoUrl }] : [];
    }),
});
