import type { orpc } from "$lib/api/orpc";
import { volumeNodeId } from "$lib/components/canvas/graph";
import { cronTimes } from "@clowder/config/cron";

const hour = 3_600_000;

/** How far the clock looks back and ahead: a nightly backup always shows its last and next run. */
export const reach = 24 * hour;

/** Above this many volumes, the clock has a row per project. */
export const groupAbove = 12;

export type ClusterVolume = Awaited<ReturnType<typeof orpc.backups.list.call>>["volumes"][number];

/** Tells a cluster's volumes apart; one no resource has goes by its name alone. */
export const volumeKey = ({ resourceId, volume }: Pick<ClusterVolume, "resourceId" | "volume">) =>
    volumeNodeId(resourceId ?? "external", volume);

/** `api / uploads`, or only the volume when nothing mounts it. */
export const volumeTitle = ({ resource, volume }: Pick<ClusterVolume, "resource" | "volume">) =>
    resource ? `${resource} / ${volume}` : volume;

/** Where a volume is, as people read it. */
export const volumePlace = ({ project }: Pick<ClusterVolume, "project">) =>
    project ?? "Outside Clowder";

export type ClockRun = Pick<
    ClusterVolume["runs"][number],
    "id" | "status" | "startedAt" | "finishedAt"
>;

/**
 * One hour of a row: what ran in it, or is about to. Each status counts the volumes with such a
 * run, so one that failed and then worked is in both.
 */
export type Block<Run extends ClockRun = ClockRun> = Record<ClockRun["status"], number> & {
    key: string;
    start: number;
    end: number;
    upcoming: boolean;
    /** How many volumes were backed up in it, or will be. */
    volumes: number;
    runs: Run[];
};

/** When a volume's backups run next, within the clock's reach. */
export function upcoming(backup: ClusterVolume["backup"], now: number) {
    if (!backup) return [];

    try {
        return cronTimes(backup, now, now + reach);
    } catch (error) {
        // A time zone the server knows and this browser doesn't.
        if (error instanceof RangeError) return [];

        throw error;
    }
}

/** Puts what ran and what is coming up into hours, across all of a row's volumes. */
export function clockBlocks<Run extends ClockRun>(
    volumes: { runs: Run[]; upcoming: number[] }[],
    now: number,
) {
    const blocks = new Map<string, Block<Run>>();

    const place = (start: number, end: number, ahead: boolean) => {
        const key = `${ahead ? "next" : "ran"}-${Math.floor(start / hour)}`;

        const block = blocks.get(key) ?? {
            key,
            start,
            end,
            upcoming: ahead,
            volumes: 0,
            running: 0,
            completed: 0,
            failed: 0,
            stopped: 0,
            runs: [],
        };

        block.start = Math.min(block.start, start);
        block.end = Math.max(block.end, end);
        blocks.set(key, block);

        return block;
    };

    for (const { runs, upcoming: times } of volumes) {
        const seen = new Map<Block<Run>, Set<ClockRun["status"]>>();

        for (const run of runs) {
            const started = run.startedAt.getTime();
            const ended = run.status === "running" ? now : (run.finishedAt?.getTime() ?? started);

            // Every other run that old has left the clock.
            if (started < now - reach && run.status !== "running") continue;

            // The machine's clock may be a little ahead of this one.
            const start = Math.min(now, Math.max(now - reach, started));
            const block = place(start, Math.min(now, Math.max(start, ended)), false);

            block.runs.push(run);
            seen.set(block, (seen.get(block) ?? new Set()).add(run.status));
        }

        for (const time of times) seen.set(place(time, time, true), new Set());

        for (const [block, statuses] of seen) {
            block.volumes += 1;

            for (const status of statuses) block[status] += 1;
        }
    }

    return [...blocks.values()].sort((a, b) => a.start - b.start);
}

/** Where a time is on the clock, in percent. */
export const clockPosition = (time: number, now: number) =>
    ((time - (now - reach)) / (2 * reach)) * 100;

/** Every six hours on the viewer's own clock. */
export function clockTicks(now: number) {
    const ticks: Date[] = [];
    const tick = new Date(now - reach);
    tick.setHours(Math.ceil((tick.getHours() + 0.01) / 6) * 6, 0, 0, 0);

    while (tick.getTime() < now + reach) {
        ticks.push(new Date(tick));
        tick.setHours(tick.getHours() + 6);
    }

    return ticks;
}
