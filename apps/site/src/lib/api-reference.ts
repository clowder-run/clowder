import spec from "../../openapi-v1.json?raw";

// Reads openapi-v1.json for the API reference (pages/docs/api.astro) and its sidebar (source.ts).

/** The parts of JSON Schema the spec uses. */
export interface Schema {
    type?: string;
    format?: string;
    description?: string;
    const?: string;
    enum?: string[];
    anyOf?: Schema[];
    oneOf?: Schema[];
    items?: Schema;
    properties?: Record<string, Schema>;
    required?: string[];
    additionalProperties?: Schema;
    pattern?: string;
    minLength?: number;
    maxLength?: number;
    minimum?: number;
    maximum?: number;
    minItems?: number;
    maxItems?: number;
    default?: boolean | string | null;
}

interface Content {
    "application/json": { schema: Schema };
}

interface OperationSpec {
    operationId: string;
    summary: string;
    description?: string;
    tags: string[];
    parameters?: { in: string; name: string; required?: boolean; schema: Schema }[];
    requestBody?: { required?: boolean; content: Content };
    responses: Record<string, { description: string; content: Content }>;
}

export interface Operation extends OperationSpec {
    method: string;
    path: string;
    tag: string;
    /** Links made while Scalar rendered the page use these, so they stay as they are. */
    anchor: string;
}

// What the API generates: tests/api/public-api.test.ts keeps the file up to date.
const { paths }: { paths: Record<string, Record<string, OperationSpec>> } = JSON.parse(spec);

export const operations: Operation[] = Object.entries(paths).flatMap(([path, item]) =>
    Object.entries(item).map(([name, operation]) => {
        const method = name.toUpperCase();
        const [tag = "Other"] = operation.tags;

        return {
            ...operation,
            method,
            path,
            tag,
            anchor: `tag/${tag.toLowerCase().replaceAll(" ", "-")}/${method}${path}`,
        };
    }),
);

/** What the API requires of a body that its schema can't say. `fields` go in the example. */
const extraRules = new Map([
    [
        "s3Connections.create",
        {
            fields: ["accessKey", "secretKey"],
            note: "A new connection needs every credential its provider lists.",
        },
    ],
    [
        "sandboxes.create",
        {
            fields: ["authorizedKeys"],
            note: "Send authorizedKeys, password or both.",
        },
    ],
]);

export const bodyNote = ({ operationId }: Operation) => extraRules.get(operationId)?.note;

const methodColors = new Map([
    ["GET", "text-green-700 dark:text-green-400"],
    ["POST", "text-blue-600 dark:text-blue-400"],
    ["PUT", "text-yellow-700 dark:text-yellow-400"],
    ["PATCH", "text-orange-700 dark:text-orange-400"],
    ["DELETE", "text-red-700 dark:text-red-400"],
]);

export const methodColor = (method: string) =>
    methodColors.get(method) ?? "text-fd-muted-foreground";

/** A type as TypeScript would write it, e.g. `string | null`. */
export function typeName(schema: Schema): string {
    if (schema.const !== undefined) return JSON.stringify(schema.const);

    if (schema.enum) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");

    const options = schema.anyOf ?? schema.oneOf;

    if (options) return [...new Set(options.map(typeName))].join(" | ");

    if (schema.items) return `${typeName(schema.items)}[]`;

    if (schema.additionalProperties)
        return `Record<string, ${typeName(schema.additionalProperties)}>`;

    if (schema.format) return schema.format;

    return schema.type ?? "unknown";
}

function range(min: number | undefined, max: number | undefined) {
    // Zod writes this for an integer without a maximum.
    if (max === Number.MAX_SAFE_INTEGER) max = undefined;

    if (min !== undefined && max !== undefined) return `${min} to ${max}`;

    if (max !== undefined) return `up to ${max}`;

    if (min !== undefined) return `at least ${min}`;
}

/** What a value must satisfy beyond its type, e.g. `1 to 100 characters`. */
export function limits(schema: Schema): string[] {
    const length = range(schema.minLength, schema.maxLength);
    const size = range(schema.minimum, schema.maximum);
    const items = range(schema.minItems, schema.maxItems);

    return [
        ...(length ? [`${length} characters`] : []),
        ...(size ? [size] : []),
        ...(items ? [`${items} items`] : []),
        ...(schema.pattern ? [`matches ${schema.pattern}`] : []),
        ...(schema.default === undefined ? [] : [`default ${JSON.stringify(schema.default)}`]),
        ...(schema.anyOf ?? []).flatMap(limits),
    ];
}

/** The objects inside a schema: none for a plain value, several when it's one of many shapes. */
export function objects(schema: Schema): Schema[] {
    if (schema.properties) return [schema];

    if (schema.items) return objects(schema.items);

    return (schema.anyOf ?? schema.oneOf ?? []).flatMap(objects);
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** The smallest value the schema accepts, plus `also`'s fields, with `<name>` where the reader fills one in. */
function sample(name: string, schema: Schema, also: string[]): Json {
    const [option] = schema.anyOf ?? schema.oneOf ?? [];

    if (option) return sample(name, option, also);

    if (schema.const !== undefined) return schema.const;

    if (schema.enum?.[0] !== undefined) return schema.enum[0];

    if (schema.items) return [sample(name, schema.items, also)];

    if (schema.properties) {
        const { properties, required = [] } = schema;

        return Object.fromEntries(
            [...new Set([...required, ...also])].flatMap((key) => {
                const property = properties[key];

                return property ? [[key, sample(key, property, also)]] : [];
            }),
        );
    }

    if (schema.type === "number" || schema.type === "integer") return schema.minimum ?? 1;

    if (schema.type === "boolean") return true;

    return `<${name}>`;
}

/** A request with only what the operation requires. */
export function curl({ operationId, method, path, requestBody }: Operation) {
    const url = path.replace(
        /\{(\w+)\}/g,
        (_, name: string) => `$${name.replace(/[A-Z]/g, "_$&").toUpperCase()}`,
    );

    const lines = [
        `curl ${method === "GET" ? "" : `-X ${method} `}"https://clowder.example.com/api/v1${url}"`,
        `-H "x-api-key: $CLOWDER_API_KEY"`,
    ];

    const schema = requestBody?.content["application/json"].schema;

    if (schema) {
        const also = extraRules.get(operationId)?.fields ?? [];

        // A patch that requires nothing still has to change something.
        const required =
            schema.required ??
            (method === "PATCH" ? Object.keys(schema.properties ?? {}).slice(0, 1) : []);

        if (required.length + also.length > 0)
            lines.push(
                `-H "content-type: application/json"`,
                `-d '${JSON.stringify(sample("body", { ...schema, required }, also), null, 2)}'`,
            );
    }

    return lines.join(" \\\n  ");
}
