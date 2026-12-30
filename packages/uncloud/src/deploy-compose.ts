import {
    createLogBatcher,
    DeploymentError,
    type DeploymentLogger,
    type DeploymentLogLevel,
} from "@clowder/db/deployments";
import { stripVTControlCharacters } from "node:util";
import { type DeployComposeEvent, encodeComposeFile, UcApiError, type UcClient } from "./index";
import { isBoolean, isNumber, isObject, isString } from "./guards";
import { dockerConfig, loginCredentials, type DockerLogin } from "./registry-logins";
import { parse } from "yaml";

// Values under these keys are credentials, e.g. a template's `POSTGRES_PASSWORD: {{ 32 }}`.
// Others (`NODE_ENV=production`, `REPLICAS=2`, ports, image tags) stay readable in logs.
const SECRET_KEY =
    /pass|pwd|secret|token|key|salt|credential|auth|private|jwt|dsn|(?:^|_)pat(?:_|$)/iu;

function urlPassword(value: string): string[] {
    const password = URL.canParse(value) ? new URL(value).password : "";

    if (!password) return [];

    try {
        return [password, decodeURIComponent(password)];
    } catch {
        // The literal credential is still masked if its escaping is invalid.
        return [password];
    }
}

/** What to mask for one variable: the whole value under a credential-like key, else only a URL password. */
export function environmentCredentials(key: string, value: string): string[] {
    return SECRET_KEY.test(key) ? [value] : urlPassword(value);
}

/** Strips terminal colors from log text and masks `values` in it, longest first. */
export function redactor(values: Iterable<string>) {
    const masked = [...new Set(values)].filter((value) => /[\p{L}\p{N}]/u.test(value));

    const secrets = new RegExp(
        masked
            .sort((a, b) => b.length - a.length)
            .map(RegExp.escape)
            .join("|"),
        "g",
    );

    return (text: string) => {
        // Saving a log line drops its zero bytes, so a secret split by one has to match here.
        const plain = stripVTControlCharacters(text.replaceAll("\0", ""));

        // The sidecar also masks values resolved from secret:// and its own token.
        return masked.length ? plain.replace(secrets, "[REDACTED]") : plain;
    };
}

/**
 * Deploys Compose through the sidecar, masking `credentials`, `secrets.*.content`, URL passwords
 * and environment values under credential-like keys in every log line and error.
 */
export async function deployCompose(
    uc: UcClient,
    compose: string,
    signal: AbortSignal,
    onLog: DeploymentLogger,
    services?: string[],
    credentials: string[] = [],
    onProgress: (percent: number) => Promise<void> = async () => {},
    recreate = false,
    logins: DockerLogin[] = [],
) {
    const values = new Set<string>();

    function add(value: string) {
        if (!value) return;

        // Uncloud unescapes `$$`, so logs contain the literal value.
        if (value.includes("$$")) add(value.replaceAll("$$", "$"));
        values.add(stripVTControlCharacters(value));

        if (value.trim()) values.add(stripVTControlCharacters(value.trim()));

        for (const password of urlPassword(value)) values.add(password);
    }

    function addEnvironment(key: string, value: string) {
        for (const credential of environmentCredentials(key, value)) add(credential);
    }

    for (const value of [...credentials, ...loginCredentials(logins)]) add(value);
    const config: unknown = parse(compose, { merge: true, maxAliasCount: 100 });

    if (isObject(config) && isObject(config.services)) {
        for (const service of Object.values(config.services)) {
            if (!isObject(service)) continue;

            for (const environment of [
                service.environment,
                isObject(service.build) ? service.build.args : undefined,
            ]) {
                if (isObject(environment) && !Array.isArray(environment)) {
                    for (const [key, value] of Object.entries(environment)) {
                        if (isString(value) || isNumber(value) || isBoolean(value))
                            addEnvironment(key, String(value));
                    }
                } else if (Array.isArray(environment)) {
                    for (const entry of environment) {
                        if (!isString(entry)) continue;
                        const separator = entry.indexOf("=");

                        if (separator !== -1)
                            addEnvironment(entry.slice(0, separator), entry.slice(separator + 1));
                    }
                }
            }
        }
    }

    if (isObject(config) && isObject(config.secrets)) {
        for (const secret of Object.values(config.secrets)) {
            if (isObject(secret) && isString(secret.content)) add(secret.content);
        }
    }

    const redact = redactor(values);

    await followDeployment(
        uc.stream.deployCompose(
            encodeComposeFile(compose),
            { services, skipHealth: false, ...(recreate && { recreate }) },
            { signal, registryConfig: logins.length ? dockerConfig(logins) : undefined },
        ),
        signal,
        onLog,
        redact,
        onProgress,
    );
}

/**
 * Logs a sidecar deployment event stream and reports progress, throwing `DeploymentError`
 * unless Uncloud confirms completion. Every log line and error goes through `redact`.
 */
export async function followDeployment(
    events: AsyncIterable<DeployComposeEvent>,
    signal: AbortSignal,
    onLog: DeploymentLogger,
    redact: (text: string) => string = stripVTControlCharacters,
    onProgress: (percent: number) => Promise<void> = async () => {},
) {
    const logs = createLogBatcher<[string, DeploymentLogLevel, string]>(async (entries) => {
        for (const [text, level, event] of entries) await onLog(text, level, event);
    });

    const log = (text: string, level: DeploymentLogLevel, event: string) => {
        logs.push([redact(text), level, event]);
    };

    let complete = false;
    let failure: string | undefined;
    // ponytail: progress = finished progress ids / plan operations. Uncloud ids don't map
    // 1:1 to operations, so it's capped at 95% until "complete"; weight by operation if it jumps.
    let operationCount = 0;
    const finished = new Set<string>();
    let reported = 0;

    const report = async (percent: number) => {
        percent = Math.round(percent);

        if (percent <= reported) return;
        reported = percent;
        await onProgress(percent);
    };

    try {
        try {
            for await (const event of events) {
                signal.throwIfAborted();

                if (!isObject(event)) throw new Error("Invalid Uncloud deployment event.");

                switch (event.type) {
                    case "plan": {
                        const operations = Array.isArray(event.operations) ? event.operations : [];
                        log(`Deployment plan: ${operations.length} operation(s).`, "info", "plan");

                        for (const op of operations) {
                            if (!isObject(op)) continue;

                            const detail = [
                                op.action,
                                op.resource,
                                op.name,
                                op.service,
                                op.image,
                                op.containerId,
                                op.machine,
                                op.order,
                            ]
                                .filter(isString)
                                .join(" ");

                            if (detail) log(detail, "info", "plan");
                        }

                        operationCount = operations.length;
                        await report(10);
                        break;
                    }

                    case "progress": {
                        const detail = [
                            ...new Set(
                                [event.parentId, event.id, event.text, event.statusText].filter(
                                    isString,
                                ),
                            ),
                        ]
                            .filter(Boolean)
                            .join(" | ");

                        const phase =
                            ["working", "done", "warning", "error"].find(
                                (phase) => phase === event.phase,
                            ) ?? "unknown";

                        const percent = Number.isFinite(event.percent)
                            ? ` (${event.percent}%)`
                            : "";

                        const size =
                            Number.isFinite(event.current) && Number.isFinite(event.total)
                                ? ` [${event.current}/${event.total}]`
                                : "";

                        log(
                            `${detail || phase}${percent}${size}`,
                            phase === "error" ? "error" : "info",
                            "progress",
                        );

                        // Error progress can precede a more useful terminal error; drain the stream.
                        if (phase === "error")
                            failure = detail || "Uncloud reported deployment failure.";

                        if (phase === "done" && isString(event.id)) {
                            finished.add(event.id);
                            await report(
                                10 +
                                    (85 * Math.min(finished.size, operationCount)) /
                                        Math.max(operationCount, 1),
                            );
                        }

                        break;
                    }

                    case "error":
                        failure =
                            isString(event.error) && event.error.trim()
                                ? event.error
                                : "Uncloud reported deployment failure.";
                        log(failure, "error", "error");
                        break;
                    case "complete":
                        complete = true;
                        log(
                            isString(event.status) ? event.status : "Deployment complete.",
                            "info",
                            "complete",
                        );
                        break;
                    default:
                        log("Unrecognized Uncloud deployment event.", "debug", "unknown");
                }
            }
        } catch (error) {
            signal.throwIfAborted();

            const reason = redact(
                error instanceof UcApiError
                    ? `Uncloud HTTP ${error.status}: ${error.message}`
                    : error instanceof Error
                      ? error.message
                      : "Uncloud deployment request failed.",
            );

            logs.push([reason, "error", "error"]);

            throw new DeploymentError(reason);
        }

        signal.throwIfAborted();

        if (failure) throw new DeploymentError(redact(failure));

        if (!complete) {
            const reason = "Uncloud stream ended without deployment completion confirmation.";
            log(reason, "error", "error");
            throw new DeploymentError(reason);
        }
    } finally {
        await logs.flush();
    }
}
