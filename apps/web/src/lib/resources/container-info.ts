import type { AppRouterClient } from "@clowder/api/routers/index";
import { Match } from "effect";
import * as v from "valibot";

import { lenient } from "./lenient";

const text = lenient(
    v.pipe(
        v.string(),
        v.check((value) => value.trim().length > 0),
    ),
);

const inspectionSchema = v.object({
    Id: text,
    Name: text,
    Image: text,
    Config: lenient(v.object({ Image: text })),
    State: lenient(
        v.object({
            Status: text,
            Health: lenient(v.object({ Status: text })),
            // Docker's last start error; Kubernetes puts why a pod isn't running here.
            Error: text,
        }),
    ),
});

export function containerInfo(
    container: Awaited<
        ReturnType<AppRouterClient["resources"]["getContainers"]>
    >[number]["container"],
) {
    const inspection = v.parse(inspectionSchema, container);
    const health = inspection.State?.Health?.Status;
    const id = inspection.Id;

    return {
        id,
        name: inspection.Name?.replace(/^\//u, "") || id || "Unnamed container",
        image: inspection.Config?.Image ?? inspection.Image ?? "Unknown image",
        status: inspection.State?.Status ?? "unknown",
        health: health ?? "Unknown",
        error: inspection.State?.Error,
        healthVariant: Match.value(health).pipe(
            Match.when("healthy", () => "success" as const),
            Match.when("unhealthy", () => "error" as const),
            Match.when("starting", () => "warning" as const),
            Match.orElse(() => "secondary" as const),
        ),
    };
}

/** Every container has exited, as after a stop; some exiting while others run is a crash. */
export function allExited(
    containers: Awaited<ReturnType<AppRouterClient["resources"]["getContainers"]>>,
) {
    return (
        containers.length > 0 &&
        containers.every(({ container }) => containerInfo(container).status === "exited")
    );
}

const toneOrder = { error: 0, warning: 1, success: 2 } as const;

/** A service's containers as canvas replica dots: failing ones first, then starting, then running. */
export function replicaHealth(
    containers: Awaited<ReturnType<AppRouterClient["resources"]["getContainers"]>>,
) {
    return containers
        .map(({ container }) => {
            const { name, status, health } = containerInfo(container);
            const state = health === "unhealthy" || health === "starting" ? health : status;

            const tone =
                state === "unhealthy" || state === "exited" || state === "dead"
                    ? ("error" as const)
                    : state === "running"
                      ? ("success" as const)
                      : ("warning" as const);

            return { name, state, tone };
        })
        .sort((a, b) => toneOrder[a.tone] - toneOrder[b.tone]);
}
