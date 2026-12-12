import { stringify } from "yaml";

export type Port =
    /** Served over HTTP(S) through Caddy, at `hostname` or else the cluster's reserved domain. */
    | { internal: number; hostname?: string; protocol?: "http" | "https" }
    /** Bound to `external` on every machine running it, like `docker run -p`. */
    | { internal: number; external: number; protocol?: "tcp" | "udp" };

export interface Volume {
    /** A named volume, created on each machine the container runs on. */
    name: string;
    containerPath: string;
    readOnly?: boolean;
}

export interface Healthcheck {
    /** A string runs in a shell; a list is `["CMD", ...]` or `["CMD-SHELL", "..."]`. */
    cmd: string | string[];
    /** Compose durations, like `"10s"`. */
    interval?: string;
    timeout?: string;
    startPeriod?: string;
    retries?: number;
}

/** One container, like Docker's: Clowder writes the Compose file for it. */
export interface ContainerProps {
    image: string;
    command?: string | string[];
    entrypoint?: string | string[];
    user?: string;
    ports?: Port[];
    volumes?: Volume[];
    healthcheck?: Healthcheck;
    replicas?: number;
    cpus?: number;
    /** A Compose size, like `"512m"`. */
    memory?: string;
}

export const containerKeys = [
    "command",
    "entrypoint",
    "user",
    "ports",
    "volumes",
    "healthcheck",
    "replicas",
    "cpus",
    "memory",
] as const satisfies (keyof ContainerProps)[];

/** Uncloud's `x-ports` syntax. */
const xPort = (port: Port) =>
    "external" in port
        ? `${port.external}:${port.internal}/${port.protocol ?? "tcp"}@host`
        : `${port.hostname ? `${port.hostname}:` : ""}${port.internal}/${port.protocol ?? "https"}`;

/** A Compose file with the one service `service`. Undefined keys are left out. */
export const composeSpec = (service: string, container: ContainerProps) =>
    stringify({
        services: {
            [service]: {
                image: container.image,
                command: container.command,
                entrypoint: container.entrypoint,
                user: container.user,
                "x-ports": container.ports?.map(xPort),
                volumes: container.volumes?.map(
                    (volume) =>
                        `${volume.name}:${volume.containerPath}${volume.readOnly ? ":ro" : ""}`,
                ),
                healthcheck: container.healthcheck && {
                    test: container.healthcheck.cmd,
                    interval: container.healthcheck.interval,
                    timeout: container.healthcheck.timeout,
                    start_period: container.healthcheck.startPeriod,
                    retries: container.healthcheck.retries,
                },
                deploy:
                    container.replicas === undefined ? undefined : { replicas: container.replicas },
                cpus: container.cpus,
                mem_limit: container.memory,
            },
        },
        volumes:
            container.volumes &&
            Object.fromEntries(container.volumes.map((volume) => [volume.name, {}])),
    });
