import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";
import { isNode, isScalar, isSeq, parse, parseDocument, stringify } from "yaml";

/** Keep in sync with the `buildctl` the web and worker images bundle. */
const BUILDKIT_IMAGE = "moby/buildkit:v0.35.2";

/** The builder's service, before its resource's prefix. */
export const BUILDER_SERVICE = "buildkit";

// Docker's DNS on 127.0.0.11 can't be reached from runtimes with a network stack of their own,
// like gVisor and Kata. The container's gateway is its machine, where Uncloud serves DNS.
const START_WITH_RUNTIME = `echo "nameserver $$(ip route | awk '/^default/ { print $$3; exit }')" > /etc/resolv.conf
exec buildkitd "$$@"`;

const KEEP_STORAGE = "--oci-worker-gc-keepstorage=";

type BuilderSettings = { runtime: string | null; cacheGb: number };

// Cache to keep, free disk to leave, most cache to use.
function keepStorage(cacheGb: number) {
    const cacheMb = cacheGb * 1000;

    return `${KEEP_STORAGE}${cacheMb},0,${cacheMb}`;
}

function runtimeEntrypoint() {
    return ["sh", "-c", START_WITH_RUNTIME, "buildkitd"];
}

/** The Compose file that runs a builder. */
export function builderCompose(builder: BuilderSettings & { machine: string }) {
    return stringify({
        services: {
            [BUILDER_SERVICE]: {
                image: BUILDKIT_IMAGE,
                // BuildKit mounts filesystems and starts containers of its own.
                privileged: true,
                ...(builder.runtime && {
                    runtime: builder.runtime,
                    entrypoint: runtimeEntrypoint(),
                }),
                command: ["--oci-worker-gc", keepStorage(builder.cacheGb)],
                volumes: ["cache:/var/lib/buildkit"],
                "x-machines": builder.machine,
            },
        },
        volumes: { cache: {} },
    });
}

const builderService = v.object({
    services: v.object({
        [BUILDER_SERVICE]: v.object({
            runtime: v.nullish(v.string()),
            command: v.fallback(v.array(v.string()), []),
        }),
    }),
});

/** The settings in a builder's Compose file, which may be edited; `saved` where it has none to read. */
export function builderSettings(compose: string | null, saved: BuilderSettings): BuilderSettings {
    let config;

    try {
        config = v.safeParse(builderService, parse(compose ?? "", { merge: true }));
    } catch {
        return saved;
    }

    if (!config.success) return saved;

    const { runtime, command } = config.output.services[BUILDER_SERVICE];
    const flag = command.find((item) => item.startsWith(KEEP_STORAGE));
    const cacheGb = Number.parseInt(flag?.slice(KEEP_STORAGE.length) ?? "", 10) / 1000;

    return {
        runtime: runtime || null,
        cacheGb: Number.isInteger(cacheGb) && cacheGb > 0 ? cacheGb : saved.cacheGb,
    };
}

/** The builder's Compose file with only its changed settings set, so edits made to it stay. */
export function updateBuilderCompose(
    compose: string,
    before: BuilderSettings,
    after: BuilderSettings,
) {
    const document = parseDocument(compose);
    const service = ["services", BUILDER_SERVICE];

    if (document.errors.length || !document.hasIn(service))
        throw new TypeError(
            `The builder's Compose file has no valid ${BUILDER_SERVICE} service. Fix it before changing its settings.`,
        );

    if (after.runtime !== before.runtime) {
        const entrypoint = document.getIn([...service, "entrypoint"]);

        // Someone's own entrypoint stays, whatever the runtime.
        const generated =
            isNode(entrypoint) && isDeepStrictEqual(entrypoint.toJS(document), runtimeEntrypoint());

        if (after.runtime) {
            document.setIn([...service, "runtime"], after.runtime);

            if (entrypoint === undefined)
                document.setIn([...service, "entrypoint"], runtimeEntrypoint());
        } else {
            document.deleteIn([...service, "runtime"]);

            if (generated) document.deleteIn([...service, "entrypoint"]);
        }
    }

    if (after.cacheGb !== before.cacheGb) {
        const command = document.getIn([...service, "command"]);

        if (!isSeq(command))
            throw new TypeError(
                "The builder's command isn't a list. Change its cache limit in the Compose file.",
            );

        const index = command.items.findIndex(
            (item) => isScalar(item) && String(item.value).startsWith(KEEP_STORAGE),
        );

        command.set(index === -1 ? command.items.length : index, keepStorage(after.cacheGb));
    }

    return document.toString();
}
