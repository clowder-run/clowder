import { isMap, isScalar, isSeq } from "yaml";
import { parseComposeDocument } from "./compose-document";

// The Deploy settings' edit of a service's Compose `build`: what builds its image, and from where.

/** `auto` builds the context's Dockerfile when the commit has one, else Railpack does. */
export type BuildWith = "auto" | "dockerfile" | "railpack";

export type BuildSettings = {
    buildWith: BuildWith;
    /** The directory to build, relative to the Compose file. */
    context: string;
    /** Relative to the context; only with `dockerfile`, where empty means `Dockerfile`. */
    dockerfile: string;
    /** Railpack's commands, only with `railpack`; empty ones it detects. */
    install: string;
    build: string;
    start: string;
};

const COMMANDS = ["install", "build", "start"] as const;

function openBuild(composeText: string, service: string) {
    const doc = parseComposeDocument(composeText);

    if (doc.errors.length > 0) throw new Error("Invalid compose YAML");

    if (!isMap(doc.getIn(["services", service], true)))
        throw new Error(`Compose has no service "${service}"`);

    const path = ["services", service, "build"];

    return { doc, path, build: doc.getIn(path, true) };
}

/**
 * How the service builds, or null when it sets no `build` of its own. Throws on invalid YAML or a
 * missing service.
 */
export function serviceBuildSettings(composeText: string, service: string): BuildSettings | null {
    const { build } = openBuild(composeText, service);

    // `build: .` is a context alone.
    if (isScalar(build))
        return {
            buildWith: "auto",
            context: String(build.value ?? ""),
            dockerfile: "",
            install: "",
            build: "",
            start: "",
        };

    if (!isMap(build)) return null;

    const railpack = build.get("x-railpack", true);
    const commands = isMap(railpack) ? railpack : undefined;

    return {
        buildWith:
            commands || build.get("x-railpack") === true
                ? "railpack"
                : build.has("dockerfile")
                  ? "dockerfile"
                  : "auto",
        context: String(build.get("context") ?? "") || ".",
        dockerfile: String(build.get("dockerfile") ?? ""),
        install: unescapeDollars(String(commands?.get("install") ?? "")),
        build: unescapeDollars(String(commands?.get("build") ?? "")),
        start: unescapeDollars(String(commands?.get("start") ?? "")),
    };
}

/** Writes the service's build settings, leaving the rest of its `build` as written. */
export function setServiceBuildSettings(
    composeText: string,
    service: string,
    settings: BuildSettings,
) {
    const { doc, path, build } = openBuild(composeText, service);

    const saved = serviceBuildSettings(composeText, service);

    const railpack = isMap(build) ? build.get("x-railpack", true) : undefined;

    const map = isScalar(build) ? doc.createNode({ context: build.value }) : build;

    if (!isMap(map)) throw new Error(`Service "${service}" has no build section`);

    map.set("context", settings.context.trim() || ".");

    if (settings.buildWith === "dockerfile")
        map.set("dockerfile", settings.dockerfile.trim() || "Dockerfile");
    else map.delete("dockerfile");

    const commands = COMMANDS.flatMap((key) => {
        const command = settings[key].trim();

        if (!command) return [];

        // An unedited command keeps its text, so a hand-written `${VAR}` stays interpolated.
        const raw = isMap(railpack) ? railpack.get(key) : undefined;

        return [
            [
                key,
                command === saved?.[key].trim() && raw !== undefined
                    ? String(raw)
                    : escapeDollars(command),
            ] as const,
        ];
    });

    if (settings.buildWith === "railpack")
        map.set(
            "x-railpack",
            commands.length ? doc.createNode(Object.fromEntries(commands)) : true,
        );
    else map.delete("x-railpack");

    doc.setIn(path, map);

    return doc.toString();
}

/** The `PORT` the service's own `environment` sets, in either of its forms. */
function servicePort(composeText: string, service: string) {
    const environment = parseComposeDocument(composeText).getIn(
        ["services", service, "environment"],
        true,
    );

    if (isMap(environment)) {
        const port = environment.get("PORT");

        return port === undefined || port === null ? undefined : String(port);
    }

    if (!isSeq(environment)) return undefined;

    const entry = environment.items.find(
        (item) => isScalar(item) && String(item.value).startsWith("PORT="),
    );

    return isScalar(entry) ? String(entry.value).slice("PORT=".length) : undefined;
}

/**
 * Why a domain on `containerPort` won't reach a service Railpack builds: Railpack apps listen on
 * `$PORT`, from the service's `environment` or else the resource's Variables (`variablesPort`).
 * Null when it will, or when the service doesn't build with Railpack.
 */
export function railpackPortWarning(
    composeText: string,
    service: string,
    containerPort: number,
    variablesPort: string | undefined,
) {
    try {
        if (serviceBuildSettings(composeText, service)?.buildWith !== "railpack") return null;
    } catch {
        return null;
    }

    const port = servicePort(composeText, service) ?? variablesPort;

    if (port === undefined)
        return `Railpack apps listen on PORT, which isn't set. Set PORT to ${containerPort}.`;

    return port === String(containerPort)
        ? null
        : `Railpack apps listen on port ${port}, from PORT. Point this domain at ${port}, or set PORT to ${containerPort}.`;
}

// Compose interpolates `x-railpack` at deploy, so a shell `$PORT` is written as `$$PORT`.
function escapeDollars(command: string) {
    return command.replaceAll("$", "$$$$");
}

function unescapeDollars(command: string) {
    return command.replaceAll("$$", "$");
}
