import { randomUUID } from "node:crypto";
import { expect, it } from "vite-plus/test";
import * as v from "valibot";
import { prunableTypes } from "../../packages/kubernetes/src/apply";
import { KubernetesApiError, type KubernetesClient } from "../../packages/kubernetes/src/client";
import { removeFromKubernetes } from "../../packages/kubernetes/src/deploy";

const NAMESPACE = "shop";

const verbs = ["list", "delete"];

/** An API server holding one Certificate, whose kind is only served once `installed`. */
function fakeCluster() {
    const state = { installed: false, unreachable: false };
    const deleted: string[] = [];

    const answer = (path: string) => {
        const [resource] = path.split("?");

        switch (resource) {
            case "/apis":
                return {
                    groups: state.installed
                        ? [{ preferredVersion: { groupVersion: "cert-manager.io/v1" } }]
                        : [],
                };

            case "/apis/authorization.k8s.io/v1/selfsubjectrulesreviews":
                return { status: { incomplete: true, resourceRules: [] } };

            case "/api/v1":
                return {
                    resources: [{ name: "services", kind: "Service", namespaced: true, verbs }],
                };

            case "/apis/cert-manager.io/v1":
                if (state.unreachable) throw new KubernetesApiError(0, "connection reset");

                return {
                    resources: [
                        { name: "certificates", kind: "Certificate", namespaced: true, verbs },
                    ],
                };

            case `/apis/cert-manager.io/v1/namespaces/${NAMESPACE}/certificates`:
                return {
                    items: [
                        {
                            metadata: {
                                name: "shop-tls",
                                managedFields: [{ manager: "clowder", operation: "Apply" }],
                            },
                        },
                    ],
                };

            default:
                return { items: [] };
        }
    };

    const unused = () => {
        throw new Error("Not used by removal.");
    };

    const client: KubernetesClient = {
        cacheKey: randomUUID(),
        request: unused,
        websocket: unused,
        json: async (schema, _method, path) => v.parse(schema, answer(path)),
        send: async (method, path) => {
            if (method === "DELETE") deleted.push(path);
        },
    };

    return { client, state, deleted };
}

const removed = [{ namespace: NAMESPACE, resourceId: randomUUID() }];

it("deletes objects of a kind installed after a deploy cached what the cluster serves", async () => {
    const { client, state, deleted } = fakeCluster();

    await prunableTypes(client, undefined, NAMESPACE);
    state.installed = true;
    await removeFromKubernetes(client, removed);

    expect(deleted).toEqual([
        `/apis/cert-manager.io/v1/namespaces/${NAMESPACE}/certificates/shop-tls`,
    ]);
});

it("fails rather than leave objects behind when a kind's API can't be reached", async () => {
    const { client, state } = fakeCluster();

    state.installed = true;
    state.unreachable = true;

    await expect(removeFromKubernetes(client, removed)).rejects.toThrow("connection reset");
});
