import { IMAGE_REGISTRY } from "./build-spec";
import { unwrap, type UcClient } from "./index";

export type DiskUsage = {
    /** The filesystems Docker keeps its data on. */
    total: number;
    free: number;
    /** By what holds them. `other` is everything that isn't Docker's. */
    images: number;
    containers: number;
    volumes: number;
    buildCache: number;
    other: number;
    /** Images no container uses that can go: roughly what removing them frees. */
    unusedImages: { count: number; size: number };
    /** Images Clowder built that no container uses, kept to roll back to. */
    keptImages: number;
    /** The biggest volumes, by their names on the machine. */
    largestVolumes: { name: string; size: number }[];
};

const LARGEST_VOLUMES = 8;

// Docker adds up files, which takes a while on a machine with many.
const MEASURE_TIMEOUT_MS = 90_000;

const REMOVE_TIMEOUT_MS = 120_000;

// `docker image rm` takes them as arguments.
const REMOVE_AT_ONCE = 200;

const SECTION = "--clowder--";

// Docker's data may be on a disk of its own, and its images on another with the containerd image store.
const MEASURE = `
df -B1 --output=source,size,used,avail "$(docker info --format '{{.DockerRootDir}}')" /var/lib/containerd 2>/dev/null | tail -n +2 | sort -u
echo ${SECTION}
docker system df --format '{{println .Size .Type}}' || exit 1
echo ${SECTION}
docker system df -v --format '{{range .Images}}{{println .Containers .UniqueSize .ID .Repository .Tag}}{{end}}{{println "${SECTION}"}}{{range .Volumes}}{{println .Size .Name}}{{end}}' || exit 1
`;

const units: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };

/** Docker's sizes, like `124.1GB`; they are powers of ten. */
export function dockerSize(text: string) {
    const match = /^([\d.]+)([kKMGTP]?B)$/u.exec(text);

    return match ? Number(match[1]) * units[match[2]!.toUpperCase()]! : 0;
}

/** Images no container uses, running or stopped. No registry has the ones Clowder `built`. */
function unusedImages(lines: string[]) {
    return lines.flatMap((line) => {
        const [containers, size = "", id = "", repository = "", tag = ""] = line.split(" ");

        if (containers !== "0") return [];

        const isNamed = [repository, tag].every((part) => part && part !== "<none>");

        return [
            {
                // By name, since an ID with several names can't be removed without force.
                reference: isNamed ? `${repository}:${tag}` : id,
                size: dockerSize(size),
                built: repository.startsWith(`${IMAGE_REGISTRY}/`),
            },
        ];
    });
}

/** Reads what `MEASURE` printed. */
export function parseDiskUsage(output: string) {
    const [disks = [], totals = [], images = [], volumes = []] = output
        .split(SECTION)
        .map((section) => section.split("\n").filter((line) => line.trim()));

    const filesystems = disks.map((line) => line.trim().split(/\s+/u).map(Number));
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
    const total = sum(filesystems.map(([, size = 0]) => size));
    // Not what's left of the total: some of it is reserved for root.
    const used = sum(filesystems.map(([, , used = 0]) => used));
    const free = sum(filesystems.map(([, , , available = 0]) => available));

    const held = (type: string) =>
        dockerSize(totals.find((line) => line.endsWith(` ${type}`))?.split(" ")[0] ?? "");

    const docker = {
        images: held("Images"),
        containers: held("Containers"),
        volumes: held("Local Volumes"),
        buildCache: held("Build Cache"),
    };

    const { built = [], pulled: unused = [] } = Object.groupBy(unusedImages(images), (image) =>
        image.built ? "built" : "pulled",
    );

    const usage: DiskUsage = {
        total,
        free,
        ...docker,
        other: Math.max(0, used - sum(Object.values(docker))),
        unusedImages: { count: unused.length, size: sum(unused.map(({ size }) => size)) },
        keptImages: sum(built.map(({ size }) => size)),
        largestVolumes: volumes
            .map((line) => {
                const [size = "", name = ""] = line.split(" ");

                return { name, size: dockerSize(size) };
            })
            .toSorted((a, b) => b.size - a.size)
            .slice(0, LARGEST_VOLUMES),
    };

    return { usage, unused: unused.map(({ reference }) => reference) };
}

async function run(uc: UcClient, machineId: string, command: string[], timeout: number) {
    return unwrap(
        uc.POST("/api/v1/machines/{id}/exec", {
            params: { path: { id: machineId } },
            body: { command },
            signal: AbortSignal.timeout(timeout),
        }),
    );
}

async function measure(uc: UcClient, machineId: string) {
    const { exitCode, stdout, stderr, truncated } = await run(
        uc,
        machineId,
        ["sh", "-c", MEASURE],
        MEASURE_TIMEOUT_MS,
    );

    if (exitCode !== 0 || truncated)
        throw new Error(
            truncated ? "Docker's answer is too long." : stderr.trim() || "Docker didn't answer.",
        );

    return parseDiskUsage(stdout);
}

/** What uses the disk Docker keeps its data on. */
export async function machineDiskUsage(uc: UcClient, machineId: string) {
    return (await measure(uc, machineId)).usage;
}

/**
 * Removes the images no container uses, and returns the usage after it. Throws when some are left.
 * Call it while nothing deploys: an image is pulled before its container exists. Docker refuses to
 * remove one that got a container meanwhile.
 */
export async function removeUnusedImages(uc: UcClient, machineId: string) {
    const { unused } = await measure(uc, machineId);
    let reason = "";

    for (let index = 0; index < unused.length; index += REMOVE_AT_ONCE) {
        const { exitCode, stderr } = await run(
            uc,
            machineId,
            ["docker", "image", "rm", "--", ...unused.slice(index, index + REMOVE_AT_ONCE)],
            REMOVE_TIMEOUT_MS,
        );

        // Docker goes on after one it can't remove, so the rest still count.
        if (exitCode !== 0) reason ||= stderr.trim().split("\n", 1)[0]!;
    }

    const after = await measure(uc, machineId);
    const left = new Set(after.unused).intersection(new Set(unused)).size;

    if (left > 0)
        throw new Error(
            `${left} of ${unused.length} images couldn't be removed${reason && `: ${reason}`}`,
        );

    return after.usage;
}
