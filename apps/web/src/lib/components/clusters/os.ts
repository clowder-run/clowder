// How a machine's OS name starts, and its mark in static/icons.
const marks = [
    ["ubuntu", "ubuntu"],
    ["debian", "debian"],
    ["raspbian", "raspberry-pi"],
    ["fedora", "fedora"],
    ["red hat", "red-hat"],
    ["rocky", "rocky-linux"],
    ["almalinux", "almalinux"],
    ["arch linux", "arch-linux"],
    ["nixos", "nixos"],
    ["opensuse", "opensuse"],
] as const;

/** The logo of an OS, or null when static/icons has none that shows on both themes. */
export function osLogo(os: string) {
    const name = os.toLowerCase();
    const mark = marks.find(([start]) => name.startsWith(start));

    return mark ? `/icons/${mark[1]}.svg` : null;
}

/** What a machine runs as people say it: `Debian 13, amd64` for `Debian GNU/Linux 13 (trixie)`. */
export function machineSystem(os: string, arch: string | null) {
    const name = os.replace(" GNU/Linux", "").replace(/\s*\(.*\)$/u, "");

    return arch ? `${name}, ${arch}` : name;
}
