import { parse } from "yaml";
import { databaseTemplate, type SiteTemplate, type TemplatePart, templates } from "@/lib/templates";
import {
    buildCanvas,
    CARD_WIDTH,
    COLUMN_GAP,
    type CanvasGraph,
    type CanvasGroup,
    type CanvasNode,
    type CanvasResource,
    cardTrays,
    type Positions,
} from "$lib/components/canvas/graph";

interface ComposeFile {
    services: Record<
        string,
        {
            image?: string;
            volumes?: string[];
            "x-ports"?: string[];
            "x-caddy"?: string;
        }
    >;
}

export interface CanvasCard {
    /** The template's part it belongs to, as an index. */
    part: number;
    name: string;
    icon: string | null;
    x: number;
    y: number;
    width: number;
    height: number;
    /** The frame around the whole template. */
    frame: boolean;
    domain?: string;
    trays: ReturnType<typeof cardTrays>;
}

export interface TemplateCanvas {
    width: number;
    height: number;
    cards: CanvasCard[];
    edges: { path: string; parts: number[] }[];
}

/** The canvas a template ends up on, laid out by the app's own code. */
export function templateCanvas(template: SiteTemplate): TemplateCanvas {
    const { parts } = template;

    const logos = Object.fromEntries(templates.map((item) => [item.slug, item.logoUrl]));

    // Like the API, which puts an app and what it comes with in one group.
    const groups: CanvasGroup[] =
        parts.length > 1
            ? [{ id: "group", projectId: "", name: template.name, icon: template.logoUrl }]
            : [];

    const graph = parts.map((part) => graphEntry(part, template));

    const resources = parts.map((part, index) => {
        // SAFETY: the canvas reads no other fields of a resource to lay it out.
        return {
            id: part.key,
            // Named like the API names them, e.g. Forgejo Database.
            name: part === parts[0] ? part.name : `${template.name} ${part.name}`,
            type: part.engine ? "database" : "compose",
            engine: part.engine ?? null,
            // Like the API: a helper whose image no template claims wears the app's logo.
            icon:
                part === parts[0] || !graph[index]?.services.some((service) => service.template)
                    ? template.logoUrl
                    : null,
            groupId: groups[0]?.id ?? null,
        } as CanvasResource;
    });

    const automatic = buildCanvas(resources, graph, groups, logos, {}).nodes;
    const partOf = (id: string) => parts.findIndex((part) => part.key === id.split(":")[0]);
    const saved: Positions = {};
    const bottoms = [0, 0];

    // The app and its helpers on the left and what they need on the right, so the lines between show.
    const columnOf = (id: string) =>
        partOf(id) > 0 && !graph[partOf(id)]?.references.length ? 1 : 0;

    if (groups.length)
        for (const node of automatic) {
            if (node.type !== "card") continue;

            const column = columnOf(node.id);

            saved[node.id] = { x: column * (CARD_WIDTH + COLUMN_GAP), y: bottoms[column] };
            bottoms[column] += (node.height ?? 0) + 24;
        }

    const { nodes, edges } = buildCanvas(resources, graph, groups, logos, saved);

    const positions = new Map(nodes.map((node) => [node.id, node]));
    const left = Math.min(...nodes.map((node) => node.position.x));
    const top = Math.min(...nodes.map((node) => node.position.y));
    const box = (node: CanvasNode) => ({ width: node.width ?? 0, height: node.height ?? 0 });

    return {
        width: Math.max(...nodes.map((node) => node.position.x + box(node).width)) - left,
        height: Math.max(...nodes.map((node) => node.position.y + box(node).height)) - top,
        cards: nodes.map((node) => {
            const frame = node.type === "stack";
            const service = frame ? undefined : node.data.service;

            return {
                part: frame ? 0 : partOf(node.id),
                name: frame
                    ? node.data.name
                    : node.data.shared && service
                      ? service.name
                      : node.data.resource.name,
                icon: node.data.icon,
                x: node.position.x - left,
                y: node.position.y - top,
                ...box(node),
                frame,
                domain: service?.domains[0],
                trays: cardTrays(service),
            };
        }),
        edges: edges.flatMap(({ source, target }) => {
            const from = positions.get(source);
            const to = positions.get(target);

            // Between two cards of one column there is no room for a line.
            if (!from || !to || columnOf(source) === columnOf(target)) return [];

            return [
                {
                    path: elbow(
                        from.position.x - left + box(from).width,
                        from.position.y - top + box(from).height / 2,
                        to.position.x - left,
                        to.position.y - top + box(to).height / 2,
                    ),
                    parts: [partOf(source), partOf(target)],
                },
            ];
        }),
    };
}

/** A connection between the facing sides of two cards: what a template needs is always to its right. */
function elbow(startX: number, startY: number, endX: number, endY: number) {
    // Clear of both borders, like the app's handles.
    const [from, to] = [startX + 3, endX - 3];
    const middle = (from + to) / 2;
    const down = Math.sign(endY - startY);
    const radius = Math.min(5, Math.abs(endY - startY) / 2);

    return [
        `M${from} ${startY}`,
        `H${middle - radius}`,
        `Q${middle} ${startY} ${middle} ${startY + down * radius}`,
        `V${endY - down * radius}`,
        `Q${middle} ${endY} ${middle + radius} ${endY}`,
        `H${to}`,
    ].join("");
}

/** The name a template's `.env` files refer to a part by: `app` for the app itself. */
const referenceKey = (key: string, slug: string) => (key === slug ? "app" : key);

/** What the API's project graph says about a resource, read from the template's files. */
function graphEntry(part: TemplatePart, { slug, parts }: SiteTemplate): CanvasGraph[number] {
    // SAFETY: the repository's own template files, which the API's tests parse as Compose.
    const compose = parse(part.compose) as ComposeFile;

    return {
        id: part.key,
        imported: false,
        importedWorkload: null,
        draftOnly: false,
        pendingDelete: false,
        changed: false,
        removed: [],
        parseError: false,
        volumes: [],
        configs: [],
        references: parts.flatMap(({ key }) =>
            part.env.includes(`{{ ${referenceKey(key, slug)}.`) ? [key] : [],
        ),
        services: Object.entries(compose.services).map(([name, service]) => {
            const volumes = (service.volumes ?? []).map((volume) => volume.split(":")[0]);
            const image = service.image?.split("/").at(-1)?.split(":")[0] ?? "";

            const isPublic =
                service["x-caddy"] || service["x-ports"]?.some((port) => port.endsWith("/https"));

            return {
                name,
                image: service.image,
                isNew: false,
                // The same match as the API's: Seafile's logo is for `seafile-mc`, not its helpers.
                template:
                    databaseTemplate(part)?.slug ??
                    (image.startsWith(slug)
                        ? slug
                        : templates.find((other) => image.startsWith(other.slug))?.slug),
                domains: isPublic
                    ? [`${part === parts[0] ? slug : `${slug}-${part.key}`}.example.com`]
                    : [],
                internalHostname: null,
                // Only exporters depend on a service here, and the canvas folds them into its card.
                dependsOn: [],
                volumes: volumes.filter((source) => /^\w/.test(source)),
                // Folders on the server, such as ${MEDIA_PATH}.
                binds: volumes.filter((source) => /^[/$]/.test(source)),
                configs: [],
                replicas: 1,
            };
        }),
    };
}

export interface PartVariables {
    /** Variables without a value, which Clowder asks for when you add the template. */
    asked: string[];
    /** The other variables, and where each value comes from. */
    filled: { name: string; value: string; automatic: boolean }[];
}

export function partVariables(part: TemplatePart, template: SiteTemplate): PartVariables {
    const variables = part.env.split("\n").flatMap((line) => {
        const [, name, value] = /^(\w+)=(.*)$/.exec(line) ?? [];

        return name ? [{ name, value }] : [];
    });

    return {
        asked: variables.flatMap(({ name, value }) => (value ? [] : [name])),
        filled: variables.flatMap(({ name, value }) =>
            value ? [{ name, ...describeValue(value, template) }] : [],
        ),
    };
}

/** Where a value in a template's .env comes from (docs: deploy/templates). */
function describeValue(value: string, { slug, parts }: SiteTemplate) {
    const automatic = (text: string) => ({ value: text, automatic: true });
    const length = /^\{\{ (?:HEX )?(\d+) \}\}$/.exec(value)?.[1];
    const source = parts.find(({ key }) => value.includes(`{{ ${referenceKey(key, slug)}.`));

    if (length) return automatic(`Random, ${length} characters`);

    if (value === "{{ UUID }}") return automatic("Random UUID");

    if (source) return automatic(`From ${source.name}`);

    if (value.includes("${CLOWDER_DOMAIN}")) return automatic("On your cluster’s domain");

    return { value, automatic: false };
}
