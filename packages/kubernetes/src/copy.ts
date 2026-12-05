import { isMap, isNode, isScalar, isSeq, parseAllDocuments, type Document, type Node } from "yaml";
import { manifestDocuments, podSpecPath } from "./documents";
import { ManifestError } from "./manifests";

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
]);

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
    const documents = parseAllDocuments(spec);

    const named = documents.filter(
        (document) => document.getIn(["metadata", "namespace"]) === from,
    );

    if (!named.length || documents.some((document) => document.errors.length)) return spec;

    for (const document of named) document.setIn(["metadata", "namespace"], to);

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
export function renameObjects(spec: string, prefix: string, namespace: string) {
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

    const expressions = documents.flatMap(({ kind, document }) =>
        kind === "Service"
            ? []
            : nodesAt(document.contents, ["spec", "selector", "matchExpressions", "*"]),
    );

    const selected = [...labelPairs(selectors), ...expressionPairs(expressions)];

    const templated = new Set(labelPairs(templates).map(({ id }) => id));

    // A pair counts once a selector picks a copied pod template with it.
    const tied = new Set(selected.flatMap(({ id }) => (templated.has(id) ? [id] : [])));

    for (const { id, value } of [...labelPairs(templates), ...selected])
        if (tied.has(id)) {
            const renamed = `${prefix}-${String(value.value)}`;

            if (renamed.length > MAX_LABEL) throw refused(`label would be "${renamed}"`);

            value.value = renamed;
        }

    for (const { kind, name, document } of documents) {
        const pod = podSpecPath(kind);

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
