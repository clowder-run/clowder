import { isMap, isNode, isScalar, isSeq, type Node } from "yaml";
import { manifestDocuments, podSpecPath } from "./documents";

// A copy of a resource's manifests for its own project, whose namespace already holds the
// original's objects. Each document is edited in place, so the copy keeps its text and comments.

/** Where an object names another: the kinds it may name, and the path to the name; `*` is every list item. */
type Reference = [kinds: string[], path: string[]];

const POD_REFERENCES: Reference[] = [
    [["PersistentVolumeClaim"], ["volumes", "*", "persistentVolumeClaim", "claimName"]],
    [["ConfigMap"], ["volumes", "*", "configMap", "name"]],
    [["Secret"], ["volumes", "*", "secret", "secretName"]],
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

/**
 * The manifests with every object named `<prefix>-<name>`, and the names they give each other
 * (claims, Services, ConfigMaps, ...) renamed along when the object is one of these. Label pairs a
 * Service or workload selector uses to pick these pods get the prefix too, so the original's
 * selectors don't pick the copy's pods. Throws a ManifestError on manifests Clowder can't deploy.
 *
 * shortcut: a NetworkPolicy's `podSelector` keeps its labels, so it also picks the original's pods;
 * add its path once someone copies one.
 */
export function renameObjects(spec: string, prefix: string) {
    const documents = manifestDocuments(spec);
    const names = new Set(documents.map(({ kind, name }) => `${kind}/${name}`));

    const templates = documents.flatMap(({ kind, document }) => {
        const pod = podSpecPath(kind);

        return pod.length
            ? nodesAt(document.contents, [...pod.slice(0, -1), "metadata", "labels"])
            : [];
    });

    const selectors = documents.flatMap(({ kind, document }) =>
        nodesAt(
            document.contents,
            kind === "Service" ? ["spec", "selector"] : ["spec", "selector", "matchLabels"],
        ),
    );

    const templated = new Set(labelPairs(templates).map(({ id }) => id));

    // A pair counts once a selector picks a copied pod template with it.
    const tied = new Set(
        labelPairs(selectors).flatMap(({ id }) => (templated.has(id) ? [id] : [])),
    );

    for (const { id, value } of labelPairs([...templates, ...selectors]))
        if (tied.has(id)) value.value = `${prefix}-${String(value.value)}`;

    for (const { kind, name, document } of documents) {
        const pod = podSpecPath(kind);

        const references = [
            ...(REFERENCES.get(kind) ?? []),
            ...(pod.length
                ? POD_REFERENCES.map(([kinds, path]): Reference => [kinds, [...pod, ...path]])
                : []),
        ];

        for (const [kinds, path] of references)
            for (const node of nodesAt(document.contents, path))
                if (
                    isScalar(node) &&
                    kinds.some((named) => names.has(`${named}/${String(node.value)}`))
                )
                    node.value = `${prefix}-${String(node.value)}`;

        document.setIn(["metadata", "name"], `${prefix}-${name}`);
    }

    // Documents without an object are empty, so leaving them out loses nothing but their comments.
    return documents.map(({ document }) => document.toString()).join("");
}
