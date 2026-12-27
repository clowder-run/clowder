import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import * as v from "valibot";
import { RAILPACK_IMAGE, runBuild, secretsHash } from "./buildctl";
import type { Workspace } from "./ssh-setup";

// Go's field names: Railpack's log messages have no JSON tags.
const prepareInfo = v.object({
    success: v.boolean(),
    logs: v.nullish(v.array(v.object({ Level: v.string(), Msg: v.string() }))),
});

/**
 * The Dockerfile that runs `railpack prepare` on the builder. Railpack runs mise on the repository's
 * own config, which can run commands, so it runs where the repository's Dockerfiles would, never on
 * the worker. It always succeeds, so the info file can say why Railpack couldn't plan the app.
 * Build variables come in as secrets, which BuildKit leaves out of its cache key; their hash, a
 * no-op `:` command, puts them back.
 */
export function prepareDockerfile(env: Record<string, string>) {
    const keys = Object.keys(env);

    // One secret a variable, so a value keeps its newlines; `$(cat)` only drops trailing ones.
    const mounts = keys.map((_, index) => ` --mount=type=secret,id=env${index}`).join("");

    const args = keys
        .map(
            (key, index) =>
                `--env ${shellQuote(key)}"=$(cat /run/secrets/env${index} 2>/dev/null)" `,
        )
        .join("");

    return `FROM ${RAILPACK_IMAGE} AS prepare
RUN --mount=type=bind,target=/app,rw${mounts} \\
    : ${secretsHash(env)}; \\
    mkdir /out && /railpack prepare /app ${args}--plan-out /out/railpack-plan.json --info-out /out/railpack-info.json > /out/railpack.log 2>&1 || true
FROM scratch
COPY --from=prepare /out /
`;
}

function shellQuote(text: string) {
    return `'${text.replaceAll("'", "'\\''")}'`;
}

/**
 * A file the build left behind. The repository's commands may have replaced it, and a symlink to
 * one of Clowder's own files, like `/proc/self/environ`, would end up in the build log.
 */
export async function readBuildOutput(path: string) {
    if (!(await lstat(path)).isFile()) throw new Error(`${path} is not a file.`);

    return readFile(path, "utf8");
}

/**
 * Writes Railpack's plan for `context` to `directory`, with build variables as its `--env`. Throws
 * with Railpack's own reasons when it can't tell how to build the app.
 */
export async function prepareRailpack(
    workspace: Workspace,
    address: string,
    context: string,
    directory: string,
    env: Record<string, string>,
    log: (line: string) => void,
    signal: AbortSignal,
) {
    const dockerfile = join(directory, "prepare");
    const plan = join(directory, "plan");

    await mkdir(dockerfile, { recursive: true });
    await writeFile(join(dockerfile, "Dockerfile"), prepareDockerfile(env));

    // An empty value has no secret, so its file is missing and reads as empty.
    const secrets = Object.values(env).flatMap((value, index) => (value ? [{ value, index }] : []));

    await runBuild(
        workspace,
        address,
        [
            "--frontend=dockerfile.v0",
            `--local=context=${context}`,
            `--local=dockerfile=${dockerfile}`,
            ...secrets.map(
                ({ index }) => `--secret=id=env${index},env=RAILPACK_PREPARE_ENV_${index}`,
            ),
            `--output=type=local,dest=${plan}`,
        ],
        Object.fromEntries(
            secrets.map(({ value, index }) => [`RAILPACK_PREPARE_ENV_${index}`, value]),
        ),
        log,
        signal,
    );

    const output = await readBuildOutput(join(plan, "railpack.log")).catch(() => "");

    for (const line of output.split("\n")) {
        const text = stripVTControlCharacters(line).trimEnd();

        if (text.trim()) log(text);
    }

    const info = v.safeParse(
        prepareInfo,
        await readBuildOutput(join(plan, "railpack-info.json"))
            .then(JSON.parse)
            .catch(() => null),
    );

    if (!info.success)
        throw new Error("Railpack didn't plan the build. Its output is in the build log.");

    // Its warnings and suggestions are in the build log already.
    const errors = (info.output.logs ?? []).flatMap(({ Level, Msg }) =>
        Level === "error" ? [Msg] : [],
    );

    if (!info.output.success)
        throw new Error(
            errors.join("\n") ||
                "Railpack couldn't tell how to build this app. Add a Dockerfile, or a railpack.json.",
        );

    return plan;
}
