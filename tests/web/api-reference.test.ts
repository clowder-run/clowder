import { expect, it } from "vite-plus/test";
import { curl, limits, objects, operations, typeName } from "../../apps/site/src/lib/api-reference";

const operation = (anchor: string) => {
    const found = operations.find((item) => item.anchor === anchor);

    if (!found) throw new Error(`No operation at ${anchor}`);

    return found;
};

it("gives every operation its own anchor", () => {
    expect(new Set(operations.map(({ anchor }) => anchor)).size).toBe(operations.length);
});

it("writes types like TypeScript", () => {
    expect(typeName({ anyOf: [{ type: "string", format: "uuid" }, { type: "null" }] })).toBe(
        "uuid | null",
    );
    expect(typeName({ type: "array", items: { type: "string" } })).toBe("string[]");
    expect(typeName({ enum: ["a", "b"], type: "string" })).toBe('"a" | "b"');
    expect(typeName({ type: "object", additionalProperties: { type: "string" } })).toBe(
        "Record<string, string>",
    );
});

it("describes limits, also those of a nullable value", () => {
    expect(limits({ anyOf: [{ type: "string", maxLength: 500 }, { type: "null" }] })).toEqual([
        "up to 500 characters",
    ]);
    expect(limits({ type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER })).toEqual([
        "at least 1",
    ]);
    expect(limits({ type: "boolean", default: false })).toEqual(["default false"]);
});

it("finds each object a value can be", () => {
    const project = { type: "object", properties: { id: { type: "string" } } };

    expect(objects({ type: "array", items: { oneOf: [project, project] } })).toHaveLength(2);
    expect(objects({ type: "string" })).toEqual([]);
});

it("writes requests with only what's required", () => {
    expect(curl(operation("tag/projects/GET/projects/{projectId}"))).toBe(
        `curl "https://clowder.example.com/api/v1/projects/$PROJECT_ID" \\
  -H "x-api-key: $CLOWDER_API_KEY"`,
    );
    expect(curl(operation("tag/projects/POST/projects"))).toContain(
        `-d '{\n  "name": "<name>",\n  "clusterId": "<clusterId>"\n}'`,
    );
    // Nothing is required, but an empty patch would change nothing.
    expect(curl(operation("tag/projects/PATCH/projects/{projectId}"))).toContain(
        `"name": "<name>"`,
    );
});
