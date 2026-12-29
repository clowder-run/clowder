/** The Uncloud release Clowder is built with (its uc and sidecar), and the one it updates machines to. */
export const UNCLOUD_VERSION = "0.22.0";

/** Whether an Uncloud daemon is older than `than`; false for development builds and unknown versions. */
export function isOlderUncloud(version: string | undefined, than = UNCLOUD_VERSION) {
    const [, release, prerelease] = /^v?(\d+\.\d+\.\d+)(-.+)?$/.exec(version ?? "") ?? [];

    if (!release) return false;

    const order = release.localeCompare(than, "en", { numeric: true });

    // A nightly like 0.22.0-nightly-abc1234 comes before 0.22.0 itself.
    return order < 0 || (order === 0 && prerelease !== undefined);
}
