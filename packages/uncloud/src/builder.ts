import { stringify } from "yaml";

/** Keep in sync with the `buildctl` the web and worker images bundle. */
const BUILDKIT_IMAGE = "moby/buildkit:v0.35.2";

/** The builder's service, before its resource's prefix. */
export const BUILDER_SERVICE = "buildkit";

// Docker's DNS on 127.0.0.11 can't be reached from runtimes with a network stack of their own,
// like gVisor and Kata. The container's gateway is its machine, where Uncloud serves DNS.
const START_WITH_RUNTIME = `echo "nameserver $$(ip route | awk '/^default/ { print $$3; exit }')" > /etc/resolv.conf
exec buildkitd "$$@"`;

/** The Compose file that runs a builder. */
export function builderCompose(builder: {
    machine: string;
    runtime: string | null;
    cacheGb: number;
}) {
    const cacheMb = builder.cacheGb * 1000;

    // Cache to keep, free disk to leave, most cache to use.
    const command = ["--oci-worker-gc", `--oci-worker-gc-keepstorage=${cacheMb},0,${cacheMb}`];

    return stringify({
        services: {
            [BUILDER_SERVICE]: {
                image: BUILDKIT_IMAGE,
                // BuildKit mounts filesystems and starts containers of its own.
                privileged: true,
                ...(builder.runtime && {
                    runtime: builder.runtime,
                    entrypoint: ["sh", "-c", START_WITH_RUNTIME, "buildkitd"],
                }),
                command,
                volumes: ["cache:/var/lib/buildkit"],
                "x-machines": builder.machine,
            },
        },
        volumes: { cache: {} },
    });
}
