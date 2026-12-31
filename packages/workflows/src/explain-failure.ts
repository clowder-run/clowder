// Client-safe: the deployment timeline and the notifications both explain errors with it.

export type FailureExplanation = {
    /** What went wrong. */
    cause: string;
    /** What to do about it. */
    fix: string;
};

/** Why a deployment failed when a disk was full, which a cluster's low disk explains. */
export const DISK_FULL = "A machine ran out of disk space.";

/**
 * What Docker, BuildKit, Uncloud and Kubernetes say, and what it means. The first match wins, so
 * the specific ones lead. The texts are fixed: they never repeat the error, which may be cut.
 */
const failures: [pattern: RegExp, explanation: FailureExplanation][] = [
    [
        /no space left on device|\bENOSPC\b/iu,
        {
            cause: DISK_FULL,
            fix: "Free some space on it, then deploy again. Old images are often the biggest.",
        },
    ],
    [
        /toomanyrequests|pull rate limit/iu,
        {
            cause: "The registry refused the download because of its rate limit.",
            fix: "Wait a while, then deploy again. Signing in to the registry raises the limit.",
        },
    ],
    [
        /did not complete successfully: exit code: 137\b|JavaScript heap out of memory/iu,
        {
            cause: "The build ran out of memory.",
            fix: "Use a builder on a machine with more memory, or make the build need less.",
        },
    ],
    [
        /pull access denied|requested access to the resource is denied/iu,
        {
            cause: "The image doesn't exist, or it's private.",
            fix: "Check the image's name.",
        },
    ],
    [
        /manifest unknown|(?:failed to resolve (?:source metadata|reference)\b.*|manifest for \S+ )not found/iu,
        {
            cause: "The registry doesn't have this image or tag, or it's private.",
            fix: "Check the image's name and tag.",
        },
    ],
    [
        /port is already allocated|address already in use/iu,
        {
            cause: "Something else on the machine already uses a port this service publishes.",
            fix: "Publish another port, or stop what uses this one.",
        },
    ],
    [
        /pre-deploy hook container .* failed with exit code/iu,
        {
            cause: "The pre-deploy command failed, so the new version wasn't started.",
            fix: "Its output is in the log above. Fix the command or what it runs, then deploy again.",
        },
    ],
    [
        /container is restarting after monitor period.*exit_code=137\b/iu,
        {
            cause: "The container was killed soon after it started, often because it ran out of memory.",
            fix: "Raise the service's memory limit or free memory on the machine, then deploy again.",
        },
    ],
    [
        /container is restarting after monitor period|CrashLoopBackOff/iu,
        {
            cause: "The app starts and stops again right away.",
            fix: "The reason is usually in the last lines of its logs, such as a missing variable or a database it can't reach.",
        },
    ],
    [
        /failed to become healthy|container is unhealthy/iu,
        {
            cause: "The app started, but its health check didn't pass.",
            fix: "Check its logs, and that the health check uses the right port and path. A slow start may need a longer start_period.",
        },
    ],
    [
        /Missing script: /iu,
        {
            cause: "The build runs a script that package.json doesn't have.",
            fix: "Add the script, or change the build command in the resource's Build settings.",
        },
    ],
    [
        /failed to calculate checksum of ref .*not found/iu,
        {
            cause: "The Dockerfile copies a file that isn't in the build context.",
            fix: "Check the path, that the file is committed, and that .dockerignore doesn't leave it out.",
        },
    ],
    [
        /Could not resolve host|Temporary failure (?:in name resolution|resolving)|getaddrinfo (?:ENOTFOUND|EAI_AGAIN)/iu,
        {
            cause: "The build couldn't look up a server it downloads from.",
            fix: "Check the address, and that the builder's machine has working DNS and internet access.",
        },
    ],
    [
        /did not complete successfully: exit code: 127\b/iu,
        {
            cause: "The build runs a command that isn't installed in its image.",
            fix: "Install it in an earlier step, or use a base image that has it.",
        },
    ],
    [
        /no start command/iu,
        {
            cause: "Railpack found no command that starts this app.",
            fix: "Set a start command in the resource's Build settings, or add a Dockerfile.",
        },
    ],
    [
        /exceeded quota/iu,
        {
            cause: "The namespace's quota doesn't allow this many pods or resources.",
            fix: "Lower the requests or replicas, or raise the quota.",
        },
    ],
    [
        /Insufficient (?:cpu|memory|ephemeral-storage)/u,
        {
            cause: "No node has enough free capacity for the pod.",
            fix: "Lower its requests, free capacity, or add a node.",
        },
    ],
    [
        /ErrImagePull|ImagePullBackOff/u,
        {
            cause: "A node couldn't pull the image.",
            fix: "Check its name and tag.",
        },
    ],
];

// The reason is close to the end; anything earlier may have been retried.
export const LAST_LINES = 60;

const IMAGE_MISSING =
    /doesn't exist, or it's private|doesn't have this image|couldn't pull the image/u;

/** Where whoever pulls the image has to be signed in. */
function privateImageFix(error: string) {
    return /ErrImagePull|ImagePullBackOff/u.test(error)
        ? "A private one needs an imagePullSecrets entry in the manifests."
        : "For a private one, add or renew its registry's login in the organization's settings.";
}

/** BuildKit's error, which only says which command failed. */
export const isBuild = (error: string) => error.startsWith("failed to solve");

function explain(text: string, error = text) {
    const found = failures.find(([pattern]) => pattern.test(text))?.[1];

    if (!found) return null;

    return IMAGE_MISSING.test(found.cause)
        ? { ...found, fix: `${found.fix} ${privateImageFix(error)}` }
        : found;
}

/**
 * What a failed deployment's error means and what to do, or null when it isn't a known one. A build
 * only reports that a command failed, so `lines` of its log are searched too, the last ones first.
 */
export function explainFailure(
    error: string | null,
    lines: readonly string[] = [],
): FailureExplanation | null {
    if (!error) return null;

    const found = explain(error);

    // What a command printed says more than its exit code.
    if (!isBuild(error) || (found && !/exit code: 127\b/u.test(error))) return found;

    for (const line of lines.slice(-LAST_LINES).toReversed()) {
        const reason = explain(line, error);

        if (reason && reason.cause !== found?.cause) return reason;
    }

    return found;
}
