import * as v from "valibot";

// Safe in the browser: the canvas checks with the same rules the API does before it sends anything.

/** An absolute path in a container. Narrow typed text with `isMountPath` or `isVolumePath`. */
export type MountPath = `/${string}`;

/** An octal file mode, like `0444`; empty leaves the container's default. Made by `parseFileMode`. */
export type FileMode = "" | `0${number}`;

export const MOUNT_PATH_HINT =
    "The mount path must be absolute, without spaces, like /etc/app.conf.";

export const VOLUME_PATH_HINT =
    "The mount path must be absolute, without spaces or colons, like /data.";

export const FILE_MODE_HINT = "The mode is three or four octal digits, like 0444.";

export function isMountPath(path: string): path is MountPath {
    return path.length <= 4096 && /^\/\S*$/u.test(path);
}

/** Volumes mount as `name:path`, so theirs can't have a colon either. */
export function isVolumePath(path: string): path is MountPath {
    return isMountPath(path) && !path.includes(":");
}

/** `444` and `0444` are both 0444; null for anything that isn't a mode. */
export function parseFileMode(text: string): FileMode | null {
    if (text === "") return "";

    // SAFETY: the pattern leaves octal digits after the leading zero.
    return /^0?[0-7]{3,4}$/u.test(text) ? (`0${text.replace(/^0/u, "")}` as FileMode) : null;
}

// The three schemas below take strings and check them, so an API key can send anything, but their type
// only accepts checked values, so our own code can't send text it hasn't checked.

// SAFETY: the check only lets mount paths through.
export const mountPathInput = v.pipe(
    v.string(),
    v.check(isMountPath, MOUNT_PATH_HINT),
) as v.GenericSchema<MountPath>;

// SAFETY: the check only lets mount paths through.
export const volumePathInput = v.pipe(
    v.string(),
    v.check(isVolumePath, VOLUME_PATH_HINT),
) as v.GenericSchema<MountPath>;

// SAFETY: the check only lets modes through, though a client may leave out the leading zero.
export const fileModeInput = v.pipe(
    v.string(),
    v.check((mode) => parseFileMode(mode) !== null, FILE_MODE_HINT),
) as v.GenericSchema<FileMode>;
