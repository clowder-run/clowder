import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dockerGateway } from "../docker-gateway";
import type {
    CaddyConfigs,
    CaddySettings,
    ClusterDiagnostics,
    DeployComposeEvent,
    DomainResponse,
    ErrorResponse,
    ImageGroup,
    LogEvent,
    Machine,
    MachineExecResponse,
    RemoveMachineResponse,
    Service,
    StatusResponse,
} from "@clowder/uncloud";
import * as v from "valibot";
import { parse } from "yaml";

export const SIDECAR_DOMAIN = "apps.e2e.test";

export const MACHINE: Machine = {
    id: "e2e-machine-1",
    name: "e2e-1",
    state: "Up",
    osPrettyName: "Debian GNU/Linux 13 (trixie)",
    arch: "amd64",
};

/** Images that make a deploy fail or never finish, so specs can drive those paths. */
export const FAILING_IMAGE = "e2e/fail";

export const HANGING_IMAGE = "e2e/hang";

/** Log lines every service streams before it starts sending heartbeats. */
export const LOG_LINES = ["listening on :3000", "GET /health 200", "worker ready"];

const composeSchema = v.object({
    services: v.record(
        v.string(),
        v.object({
            image: v.optional(v.string()),
            "x-ports": v.optional(v.array(v.string()), []),
            environment: v.optional(
                v.union([
                    v.array(v.string()),
                    v.record(v.string(), v.nullable(v.union([v.string(), v.number()]))),
                ]),
            ),
        }),
    ),
});

function environmentList(
    environment: v.InferOutput<typeof composeSchema>["services"][string]["environment"],
) {
    if (!environment) return [];

    if (Array.isArray(environment)) return environment;

    return Object.entries(environment).map(([key, value]) => `${key}=${value ?? ""}`);
}

/** A running service as `docker inspect` would describe its one container. */
function runningService(name: string, image: string, env: string[], ports: string[]): Service {
    const startedAt = new Date().toISOString();

    return {
        id: `svc-${name}`,
        name,
        mode: "replicated",
        hookContainers: [],
        containers: [
            {
                machineId: MACHINE.id,
                machineName: MACHINE.name,
                container: {
                    Id: `ctr-${name}`,
                    Name: `/${name}-e2e`,
                    Created: startedAt,
                    State: {
                        Status: "running",
                        Running: true,
                        StartedAt: startedAt,
                        Health: { Status: "healthy" },
                    },
                    Config: {
                        Image: image,
                        Env: env,
                        Labels: {
                            "uncloud.service.name": name,
                            "uncloud.service.ports": ports.join(","),
                        },
                    },
                },
            },
        ],
    };
}

function sendEvent(response: ServerResponse, event: DeployComposeEvent | LogEvent) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
}

/** Everything the fake answers with as JSON. */
type Reply =
    | string[]
    | CaddyConfigs
    | CaddySettings
    | ClusterDiagnostics
    | DomainResponse
    | ErrorResponse
    | MachineExecResponse
    | RemoveMachineResponse
    | StatusResponse
    | Service
    | { items: ImageGroup[] | Machine[] | Service[] }
    | { status: number; truncated: boolean; body: string };

function json(response: ServerResponse, status: number, body: Reply) {
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(JSON.stringify(body));
}

/**
 * What GreptimeDB (reached through the sidecar's HTTP proxy) answers. Initialization only
 * needs to see this machine reporting metrics and at least one log line; every other query
 * finds no data, so monitoring pages show their empty states, unless `metered` names a service
 * to report steady metrics for, and HTTP traffic for every hostname asked about.
 */
function monitoringAnswer(path: string, form: Record<string, string>, metered: string | undefined) {
    const query = form.sql ?? "";

    if (path.includes("/prometheus/")) {
        const result = !metered
            ? []
            : /caddy_http|visitor_requests/u.test(form.query ?? "")
              ? httpSeries(form)
              : [steadySeries(form, metered)];

        return { status: "success", data: { resultType: "matrix", result } };
    }

    // Every table asked for exists once metrics are reported.
    if (metered && query.includes("information_schema.tables"))
        return {
            code: 0,
            output: [
                {
                    records: {
                        rows: [...query.split(" IN ")[1]!.matchAll(/'([^']+)'/gu)].map(
                            ([, table]) => [table],
                        ),
                    },
                },
            ],
        };

    const rows = query.includes("node_uname_info")
        ? [[MACHINE.id]]
        : query.includes("COUNT(*)") && query.includes("docker_logs")
          ? [[1]]
          : [];

    return { code: 0, output: [{ records: { rows } }] };
}

const monitoringSchema = v.object({
    path: v.string(),
    form: v.optional(v.record(v.string(), v.string()), {}),
});

const machineSchema = v.object({ id: v.string(), name: v.string(), state: v.string() });

/** A constant sample at every step of a range query, for MACHINE or a service on it. */
function steadySeries({ query = "", start, end, step }: Record<string, string>, service: string) {
    const values: [number, string][] = [];

    for (let time = Number(start); time <= Number(end); time += Number(step))
        values.push([time, "1"]);

    return {
        metric: {
            machine_id: MACHINE.id,
            ...(query.includes("container_label_uncloud_service_id") && {
                container_label_uncloud_service_id: `svc-${service}`,
                name: `${service}-e2e`,
            }),
        },
        values,
    };
}

/** Steady Caddy traffic for every hostname in the query: 10 requests/s, of which 1% fail, all answered within 0.1 s. */
function httpSeries(form: Record<string, string>) {
    const { query = "" } = form;
    const hosts = /host=~"([^"]+)"/u.exec(query)?.[1]?.replaceAll("\\", "").split("|") ?? [];

    const series: [labels: Record<string, string>, value: number][] = query.includes("country")
        ? [
              [{ country: "RO", client: "desktop", proto: "HTTP/2.0" }, 750],
              [{ country: "DE", client: "bot", proto: "HTTP/1.1" }, 250],
          ]
        : query.includes("_bucket")
          ? [
                [{ le: "0.05" }, 5],
                [{ le: "0.1" }, 10],
                [{ le: "+Inf" }, 10],
            ]
          : query.includes("size_bytes")
            ? [[{}, 1024]]
            : [
                  [{ status_class: "2xx" }, 9.9],
                  [{ status_class: "5xx" }, 0.1],
              ];

    return hosts.flatMap((host) =>
        series.map(([labels, value]) => {
            const values: [number, string][] = [];

            for (let time = Number(form.start); time <= Number(form.end); time += Number(form.step))
                values.push([time, String(value)]);

            return { metric: { host, ...labels }, values };
        }),
    );
}

/**
 * Just enough of the Uncloud sidecar for the app: cluster info, machines, a deploy stream
 * that records services, service lookups, and log streams. Unknown routes get a fast 404 so
 * nothing in the app hangs. `/__received` and `/__reset` let specs (in other processes)
 * inspect and clear what was deployed, `/__machines` adds a machine next to MACHINE, and
 * `/__metrics` makes the monitoring stack report metrics for the service it is sent.
 */
export async function startFakeSidecar() {
    let received: string[] = [];
    let workers: Machine[] = [];
    let imagesRemoved = false;
    let metered: string | undefined;
    const services = new Map<string, Service>();
    const reserved = { domain: SIDECAR_DOMAIN, reserved: true };
    let domain: { domain: string; reserved: boolean } | null = reserved;

    /** Deploys the compose file, or only the `only` services of it when given. */
    function deploy(compose: string, only: string[] | undefined, response: ServerResponse) {
        received.push(compose);
        const parsed = v.parse(composeSchema, parse(compose));

        const entries = Object.entries(parsed.services).filter(
            ([name]) => !only?.length || only.includes(name),
        );

        response.writeHead(200, { "Content-Type": "text/event-stream" });
        sendEvent(response, {
            type: "plan",
            operations: entries.map(([name, service]) => ({
                action: "create",
                resource: "container",
                service: name,
                image: service.image,
            })),
        });

        if (entries.some(([, service]) => service.image === HANGING_IMAGE)) {
            // Held open until the worker cancels the deploy and drops the connection.
            sendEvent(response, {
                type: "progress",
                id: "pull",
                phase: "working",
                text: "Pulling",
            });

            return;
        }

        if (entries.some(([, service]) => service.image === FAILING_IMAGE)) {
            sendEvent(response, {
                type: "error",
                error: `Unable to pull image ${FAILING_IMAGE}: manifest unknown`,
            });
            response.end();

            return;
        }

        for (const [name, service] of entries) {
            const image = service.image ?? "unknown";
            services.set(
                name,
                runningService(
                    name,
                    image,
                    environmentList(service.environment),
                    service["x-ports"],
                ),
            );
            sendEvent(response, {
                type: "progress",
                id: name,
                phase: "done",
                text: `Started ${name}`,
            });
        }

        sendEvent(response, { type: "complete", status: "Deployment complete." });
        response.end();
    }

    function streamLogs(serviceName: string, follow: boolean, response: ServerResponse) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });

        for (const message of LOG_LINES)
            sendEvent(response, {
                stream: "stdout",
                timestamp: new Date().toISOString(),
                message,
                metadata: {
                    serviceName,
                    serviceId: `svc-${serviceName}`,
                    machineId: MACHINE.id,
                    machineName: MACHINE.name,
                    containerId: `ctr-${serviceName}`,
                },
            });

        if (!follow) {
            response.end();

            return;
        }

        const heartbeat = setInterval(
            () => sendEvent(response, { stream: "heartbeat", timestamp: new Date().toISOString() }),
            1_000,
        );

        response.on("close", () => clearInterval(heartbeat));
    }

    const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];

        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const url = new URL(request.url ?? "/", "http://sidecar");
        const path = url.pathname;
        const get = request.method === "GET";

        if (path === "/__received") return json(response, 200, received);

        if (path === "/__reset") {
            received = [];
            services.clear();
            domain = reserved;
            workers = [];
            imagesRemoved = false;
            metered = undefined;

            return json(response, 200, received);
        }

        if (request.method === "POST" && path === "/__metrics") {
            metered = Buffer.concat(chunks).toString();

            return json(response, 200, { status: "reporting" });
        }

        if (request.method === "POST" && path === "/__machines") {
            workers.push(v.parse(machineSchema, JSON.parse(Buffer.concat(chunks).toString())));

            return json(response, 200, { status: "added" });
        }

        // Like Uncloud: one domain at a time, and DELETE releases a reserved one.
        if (path === "/api/v1/cluster/domain") {
            if (request.method === "PUT") {
                if (domain)
                    return json(response, 409, { error: "cluster domain already configured" });

                const { name } = v.parse(
                    v.object({ name: v.string() }),
                    JSON.parse(Buffer.concat(chunks).toString()),
                );

                domain = { domain: name, reserved: false };
            }

            if (request.method === "DELETE") {
                domain = null;

                return json(response, 200, { status: "cleared" });
            }

            return domain
                ? json(response, 200, domain)
                : json(response, 404, { error: "cluster domain not found" });
        }

        if (get && path === "/api/v1/cluster/diagnostics") {
            const diagnostics: ClusterDiagnostics = {
                status: "healthy",
                issues: [],
                machines: [{ ...MACHINE, connected: true }, ...workers],
                links: [],
                versionDrift: false,
            };

            return json(response, 200, diagnostics);
        }

        if (get && path === "/api/v1/caddy")
            return json(response, 200, { deployed: false, image: "", caddyfile: "" });

        if (get && path === "/api/v1/caddy/configs")
            return json(response, 200, { items: [], drift: false });

        if (get && path === "/api/v1/machines")
            return json(response, 200, { items: [MACHINE, ...workers] });

        const machine = /^\/api\/v1\/machines\/([^/]+)$/u.exec(path);

        // Like the sidecar: it can't remove the machine it reaches Uncloud through.
        if (request.method === "DELETE" && machine) {
            const id = decodeURIComponent(machine[1]!);
            const removed = workers.find((worker) => worker.id === id);

            if (id === MACHINE.id)
                return json(response, 422, {
                    error: `the sidecar reaches Uncloud through machine "${MACHINE.name}", so it can't remove it`,
                });

            if (!removed) return json(response, 404, { error: "machine not found" });

            workers = workers.filter((worker) => worker !== removed);

            return json(response, 200, {
                id: removed.id,
                name: removed.name,
                containers: 0,
                reset: removed.state === "Up",
            });
        }

        // Initialization checks that the sidecar installed the GeoIP database on each machine.
        if (request.method === "POST" && /^\/api\/v1\/machines\/[^/]+\/exec$/u.test(path)) {
            // Once asked to remove images, the next measurement finds none unused.
            imagesRemoved ||= Buffer.concat(chunks).toString().includes('"rm"');

            return json(response, 200, {
                machineId: MACHINE.id,
                machineName: MACHINE.name,
                exitCode: 0,
                // What the disk usage dialog's command prints; the others ignore it.
                stdout: [
                    "/dev/sda1 100000000000 80000000000 20000000000",
                    "40GB Images\n10GB Local Volumes",
                    `${imagesRemoved ? 1 : 0} 12GB sha256:aaa ghcr.io/acme/app 1.0`,
                    "8GB shop_data",
                ].join("\n--clowder--\n"),
                stderr: "",
                truncated: false,
            });
        }

        if (get && path === "/api/v1/services")
            return json(response, 200, { items: [...services.values()] });

        // Nothing pulled yet, so the Compose editor asks registries for sizes instead.
        if (get && path === "/api/v1/images")
            return json(response, 200, { items: [{ images: [], containerdStore: true }] });

        if (request.method === "POST" && path === "/api/v1/services/deploy/compose") {
            const body = v.parse(
                v.object({
                    compose: v.string(),
                    options: v.optional(v.object({ services: v.optional(v.array(v.string())) })),
                }),
                JSON.parse(Buffer.concat(chunks).toString()),
            );

            return deploy(
                Buffer.from(body.compose, "base64").toString(),
                body.options?.services,
                response,
            );
        }

        if (request.method === "POST" && /^\/api\/v1\/services\/[^/]+\/http$/u.test(path)) {
            const { path: target, form } = v.parse(
                monitoringSchema,
                JSON.parse(Buffer.concat(chunks).toString()),
            );

            return json(response, 200, {
                status: 200,
                truncated: false,
                body: JSON.stringify(monitoringAnswer(target, form, metered)),
            });
        }

        const logs = /^\/api\/v1\/services\/([^/]+)\/logs$/u.exec(path);

        if (get && logs) {
            const service = services.get(decodeURIComponent(logs[1]!).replace(/^svc-/u, ""));

            if (!service) return json(response, 404, { error: "service not found" });

            return streamLogs(service.name, url.searchParams.get("follow") === "true", response);
        }

        const lookup = /^\/api\/v1\/services\/([^/]+)$/u.exec(path);

        if (get && lookup) {
            const id = decodeURIComponent(lookup[1]!);
            const service = services.get(id) ?? services.get(id.replace(/^svc-/u, ""));

            return service
                ? json(response, 200, service)
                : json(response, 404, { error: "service not found" });
        }

        if (request.method === "DELETE" && lookup) {
            const id = decodeURIComponent(lookup[1]!);

            return services.delete(id)
                ? json(response, 200, { status: "removed" })
                : json(response, 404, { error: "service not found" });
        }

        json(response, 404, { error: `fake sidecar: no route for ${request.method} ${path}` });
    });

    // Clowder refuses loopback sidecars, so it listens on a private address like a real one.
    const host = dockerGateway();
    server.listen(0, host);
    await once(server, "listening");
    // SAFETY: listen(0, host) creates a TCP server, never a Unix socket.
    const { port } = server.address() as AddressInfo;

    return {
        url: `http://${host}:${port}`,
        stop: () =>
            new Promise<void>((done) => {
                server.closeAllConnections();
                server.close(() => done());
            }),
    };
}
