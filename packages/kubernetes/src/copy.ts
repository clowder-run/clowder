import YAML, {
    isAlias,
    isMap,
    isNode,
    isScalar,
    isSeq,
    YAMLMap,
    type Document,
    type Node,
} from "yaml";
import { manifestDocuments, podSpecPath } from "./documents";
import { ManifestError, parseManifestDocuments } from "./manifests";

// A copy of a resource's manifests for its own project, whose namespace already holds the
// original's objects. Each document is edited in place, so the copy keeps its text and comments.

/** Where an object names another: the kinds it may name, and the path to the name; `*` is every list item. */
type Reference = [kinds: string[], path: string[]];

const POD_REFERENCES: Reference[] = [
    [["PersistentVolumeClaim"], ["volumes", "*", "persistentVolumeClaim", "claimName"]],
    [["ConfigMap"], ["volumes", "*", "configMap", "name"]],
    [["Secret"], ["volumes", "*", "secret", "secretName"]],
    [["ConfigMap"], ["volumes", "*", "projected", "sources", "*", "configMap", "name"]],
    [["Secret"], ["volumes", "*", "projected", "sources", "*", "secret", "name"]],
    [["Secret"], ["imagePullSecrets", "*", "name"]],
    [["ServiceAccount"], ["serviceAccountName"]],
    ...["containers", "initContainers"].flatMap((list): Reference[] => [
        [["ConfigMap"], [list, "*", "envFrom", "*", "configMapRef", "name"]],
        [["Secret"], [list, "*", "envFrom", "*", "secretRef", "name"]],
        [["ConfigMap"], [list, "*", "env", "*", "valueFrom", "configMapKeyRef", "name"]],
        [["Secret"], [list, "*", "env", "*", "valueFrom", "secretKeyRef", "name"]],
    ]),
];

const REFERENCES = new Map<string, Reference[]>([
    ["StatefulSet", [[["Service"], ["spec", "serviceName"]]]],
    [
        "HorizontalPodAutoscaler",
        [
            [
                ["Deployment", "StatefulSet"],
                ["spec", "scaleTargetRef", "name"],
            ],
        ],
    ],
    ["HTTPRoute", [[["Service"], ["spec", "rules", "*", "backendRefs", "*", "name"]]]],
    [
        "Ingress",
        [
            [
                ["Service"],
                ["spec", "rules", "*", "http", "paths", "*", "backend", "service", "name"],
            ],
            [["Service"], ["spec", "defaultBackend", "service", "name"]],
            [["Secret"], ["spec", "tls", "*", "secretName"]],
        ],
    ],
]);

// The longest names the API server takes: Services and label values are DNS labels, and a
// StatefulSet's pods carry a `<name>-<hash>` revision label, its hash up to 10 characters.
const MAX_NAME = new Map([
    ["Service", 63],
    ["StatefulSet", 52],
    // Its Jobs are named `<name>-<11-digit time>`.
    ["CronJob", 52],
]);

/** Where a pod spec picks other pods by `labelSelector`: (anti-)affinity terms and spreading. */
const POD_SELECTOR_TERMS = [
    ...["podAffinity", "podAntiAffinity"].flatMap((affinity) => [
        ["affinity", affinity, "requiredDuringSchedulingIgnoredDuringExecution", "*"],
        [
            "affinity",
            affinity,
            "preferredDuringSchedulingIgnoredDuringExecution",
            "*",
            "podAffinityTerm",
        ],
    ]),
    ["topologySpreadConstraints", "*"],
];

const MAX_LABEL = 63;

const refused = (what: string) =>
    new ManifestError(
        `Its ${what}, which Kubernetes refuses. Pick a shorter copy name that starts with a letter.`,
    );

/** The nodes at `path` under `node`, where `*` steps into every item of a list. */
function nodesAt(node: Node | null, path: string[]): Node[] {
    const [step, ...rest] = path;

    if (step === undefined) return node ? [node] : [];

    if (step === "*")
        return isSeq(node)
            ? node.items.flatMap((item) => (isNode(item) ? nodesAt(item, rest) : []))
            : [];

    const child = isMap(node) ? node.get(step, true) : null;

    return isNode(child) ? nodesAt(child, rest) : [];
}

/**
 * A RoleBinding's names of copied objects, by kind: its Role (never a ClusterRole of the same name)
 * and its ServiceAccount subjects in `namespace` (never a User, a Group or another namespace's).
 */
function bindingReferences(document: Document, namespace: string) {
    const roleRef = document.get("roleRef", true);
    const subjects = document.get("subjects", true);

    return [
        ...(isMap(roleRef) && roleRef.get("kind") === "Role"
            ? [{ kind: "Role", node: roleRef.get("name", true) }]
            : []),
        ...(isSeq(subjects) ? subjects.items : []).flatMap((subject) =>
            isMap(subject) &&
            subject.get("kind") === "ServiceAccount" &&
            (subject.get("namespace") ?? namespace) === namespace
                ? [{ kind: "ServiceAccount", node: subject.get("name", true) }]
                : [],
        ),
    ];
}

/** Each `key: value` of the label maps, as `key=value` with the value's node. */
function labelPairs(maps: Node[]) {
    return maps
        .flatMap((map) => (isMap(map) ? map.items : []))
        .flatMap(({ key, value }) =>
            isScalar(key) && isScalar(value)
                ? [{ id: `${String(key.value)}=${String(value.value)}`, value }]
                : [],
        );
}

/** Each value of `matchExpressions` items, as `key=value` with the value's node. */
function expressionPairs(expressions: Node[]) {
    return expressions.flatMap((expression) => {
        const key = isMap(expression) ? expression.get("key", true) : null;
        const values = isMap(expression) ? expression.get("values", true) : null;

        return isScalar(key) && isSeq(values)
            ? values.items.flatMap((value) =>
                  isScalar(value)
                      ? [{ id: `${String(key.value)}=${String(value.value)}`, value }]
                      : [],
              )
            : [];
    });
}

/**
 * The manifests with each object that names namespace `from` moved to `to`, for a resource going to
 * another project: deploys refuse any namespace but the project's. `spec` itself when none does.
 */
export function retargetNamespace(spec: string, from: string, to: string) {
    const documents = parseManifestDocuments(spec);

    // Each object's own namespace, and the one a RoleBinding names its ServiceAccounts in.
    const named = documents
        .flatMap((document) => [
            ...nodesAt(document.contents, ["metadata", "namespace"]),
            ...(document.get("kind") === "RoleBinding"
                ? nodesAt(document.contents, ["subjects", "*", "namespace"])
                : []),
        ])
        .flatMap((node) => (isScalar(node) && node.value === from ? [node] : []));

    if (!named.length || documents.some((document) => document.errors.length)) return spec;

    for (const node of named) node.value = to;

    return documents.map((document) => document.toString()).join("");
}

/**
 * The manifests with every object named `<prefix>-<name>`, and the names they give each other
 * (claims, Services, ConfigMaps, ...) renamed along when the object is one of these. Label pairs a
 * Service or workload selector uses to pick these pods get the prefix too, so the original's
 * selectors don't pick the copy's pods. Throws a ManifestError on manifests Clowder can't deploy.
 *
 * shortcut: a NetworkPolicy's `podSelector` keeps its labels, so it also picks the original's pods;
 * add its path once someone copies one.
 */
/** Pod spec path for every Kubernetes kind that runs pods, including immutable Job and Pod. */
function copyPodSpecPath(kind: string): string[] {
    if (kind === "Job") return ["spec", "template", "spec"];

    if (kind === "Pod") return ["spec"];

    return podSpecPath(kind);
}

/** Label map path on the pods created by `kind`. */
function copyPodLabelsPath(kind: string): string[] {
    if (kind === "Pod") return ["metadata", "labels"];

    const pod = copyPodSpecPath(kind);

    return pod.length ? [...pod.slice(0, -1), "metadata", "labels"] : [];
}

function expandDocumentAliases(document: Document) {
    let hasAliases = false;

    YAML.visit(document, {
        Alias: () => {
            hasAliases = true;

            return YAML.visit.BREAK;
        },
    });

    if (!hasAliases) return;

    try {
        JSON.stringify(document.toJS({ maxAliasCount: 100 }));
    } catch {
        throw new ManifestError("Manifests contain cyclic or too many YAML aliases.");
    }

    YAML.visit(document, {
        Alias: (_, alias) => {
            const copy = alias.resolve(document)?.clone();

            return isNode(copy) ? copy : undefined;
        },
    });

    const isMergePair = (pair: YAML.Pair) =>
        isScalar(pair.key) &&
        pair.key.value === "<<" &&
        pair.key.type === "PLAIN" &&
        (!pair.key.tag || pair.key.tag === "tag:yaml.org,2002:merge") &&
        (isMap(pair.value) ||
            (isSeq(pair.value) && pair.value.items.length > 0 && pair.value.items.every(isMap)));

    YAML.visit(document, {
        Node: (_, node) => {
            if (!isAlias(node)) node.anchor = undefined;

            if (!isMap(node) || !node.items.some(isMergePair)) return;

            const merged = new YAMLMap(document.schema);
            const entries = new Map<string, ReturnType<Node["clone"]> | Node | null>();

            for (const pair of node.items) {
                if (isMergePair(pair)) {
                    const sources = isSeq(pair.value) ? pair.value.items : [pair.value];

                    for (const source of sources) {
                        if (!isMap(source)) continue;

                        for (const item of source.items) {
                            const key = isScalar(item.key) ? String(item.key.value) : null;

                            if (key !== null && !entries.has(key))
                                entries.set(key, isNode(item.value) ? item.value.clone() : null);
                        }
                    }

                    continue;
                }

                const key = isScalar(pair.key) ? String(pair.key.value) : null;

                if (key !== null) entries.set(key, isNode(pair.value) ? pair.value : null);
            }

            for (const [key, value] of entries) merged.set(document.createNode(key), value);

            return merged;
        },
    });
}

export function renameObjects(spec: string, prefix: string, namespace: string) {
    const documents = manifestDocuments(spec);

    for (const { document } of documents) expandDocumentAliases(document);

    const names = new Set(documents.map(({ kind, name }) => `${kind}/${name}`));

    const templates = documents.flatMap(({ kind, document }) => {
        const labelsPath = copyPodLabelsPath(kind);

        return labelsPath.length ? nodesAt(document.contents, labelsPath) : [];
    });

    // A claim's selector picks PersistentVolumes, not pods.
    const picking = documents.filter(({ kind }) => kind !== "PersistentVolumeClaim");

    const selectors = picking.flatMap(({ kind, document }) =>
        nodesAt(
            document.contents,
            kind === "Service" ? ["spec", "selector"] : ["spec", "selector", "matchLabels"],
        ),
    );

    const expressions = picking.flatMap(({ kind, document }) =>
        kind === "Service"
            ? []
            : nodesAt(document.contents, ["spec", "selector", "matchExpressions", "*"]),
    );

    const selected = [...labelPairs(selectors), ...expressionPairs(expressions)];

    // Terms that pick pods in this namespace only: another namespace's pods keep their labels.
    const local = (term: Node) =>
        isMap(term) &&
        // `namespaceSelector: null` is the same as leaving it out.
        term.get("namespaceSelector") == null &&
        nodesAt(term, ["namespaces", "*"]).every(
            (entry) => isScalar(entry) && entry.value === namespace,
        );

    // Scheduling labels tie too, so a copy spreads its own pods, not the original's.
    const scheduling = documents.flatMap(({ kind, document }) => {
        const pod = copyPodSpecPath(kind);

        const labelSelectors = pod.length
            ? POD_SELECTOR_TERMS.flatMap((path) =>
                  nodesAt(document.contents, [...pod, ...path]),
              ).flatMap((term) => (local(term) ? nodesAt(term, ["labelSelector"]) : []))
            : [];

        return [
            ...labelPairs(labelSelectors.flatMap((node) => nodesAt(node, ["matchLabels"]))),
            ...expressionPairs(
                labelSelectors.flatMap((node) => nodesAt(node, ["matchExpressions", "*"])),
            ),
        ];
    });

    const templated = new Set(labelPairs(templates).map(({ id }) => id));

    // A pair counts once a selector picks a copied pod template with it.
    const tied = new Set(
        [...selected, ...scheduling].flatMap(({ id }) => (templated.has(id) ? [id] : [])),
    );

    for (const { id, value } of [...labelPairs(templates), ...selected, ...scheduling])
        if (tied.has(id)) {
            const renamed = `${prefix}-${String(value.value)}`;

            if (renamed.length > MAX_LABEL) throw refused(`label would be "${renamed}"`);

            value.value = renamed;
        }

    for (const { kind, name, document } of documents) {
        const pod = copyPodSpecPath(kind);

        const references = [
            ...(REFERENCES.get(kind) ?? []),
            ...(pod.length
                ? POD_REFERENCES.map(([kinds, path]): Reference => [kinds, [...pod, ...path]])
                : []),
        ];

        const targets = [
            ...references.flatMap(([kinds, path]) =>
                nodesAt(document.contents, path).map((node) => ({ kinds, node })),
            ),
            ...(kind === "RoleBinding" ? bindingReferences(document, namespace) : []).map(
                ({ kind: named, node }) => ({ kinds: [named], node }),
            ),
        ];

        for (const { kinds, node } of targets)
            if (
                isScalar(node) &&
                kinds.some((named) => names.has(`${named}/${String(node.value)}`))
            )
                node.value = `${prefix}-${String(node.value)}`;

        const renamed = `${prefix}-${name}`;

        if (
            renamed.length > (MAX_NAME.get(kind) ?? 253) ||
            (kind === "Service" && !/^[a-z]/u.test(renamed))
        )
            throw refused(`${kind} would be named "${renamed}"`);

        document.setIn(["metadata", "name"], renamed);
    }

    // Documents without an object are empty, so leaving them out loses nothing but their comments.
    return documents.map(({ document }) => document.toString()).join("");
}

/** Each container env entry of the workloads Clowder edits, keyed by object, container and name. */
function envEntries(documents: ReturnType<typeof manifestDocuments>) {
    return documents.flatMap(({ kind, name, document }) => {
        const pod = podSpecPath(kind);

        if (!pod.length) return [];

        return ["containers", "initContainers"].flatMap((list) =>
            nodesAt(document.contents, [...pod, list, "*"]).flatMap((container) => {
                const containerName = isMap(container) ? String(container.get("name")) : "";

                return nodesAt(container, ["env", "*"]).flatMap((entry) =>
                    isMap(entry)
                        ? [
                              {
                                  id: `${kind}/${name}/${containerName}/${String(entry.get("name"))}`,
                                  entry,
                              },
                          ]
                        : [],
                );
            }),
        );
    });
}

/**
 * `spec` with the container env values `current` sets for the same entry, for syncing a fork: the
 * parent's new entries arrive, the fork's own values stay. Kinds Clowder doesn't edit keep `spec`'s.
 */
export function keepEnvValues(spec: string, current: string) {
    const own = new Map(envEntries(manifestDocuments(current)).map(({ id, entry }) => [id, entry]));
    const documents = manifestDocuments(spec);
    let changed = false;

    for (const { id, entry } of envEntries(documents)) {
        const kept = own.get(id);

        if (!kept) continue;

        for (const key of ["value", "valueFrom"]) {
            const node = kept.get(key, true);

            if (isNode(node)) entry.set(key, node.clone());
            else entry.delete(key);
        }

        changed = true;
    }

    return changed ? documents.map(({ document }) => document.toString()).join("") : spec;
}
