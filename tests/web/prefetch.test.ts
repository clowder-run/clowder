import { expect, it } from "vite-plus/test";
import type { createQueryClient } from "../../apps/web/src/lib/api/orpc";
import { prefetchQueries } from "../../apps/web/src/lib/server/prefetch";

type PrefetchClient = ReturnType<typeof createQueryClient>;

it("dehydrates prefetched queries and clears the QueryClient afterward", async () => {
    let capturedClient: PrefetchClient | undefined;

    const dehydrated = await prefetchQueries([
        async (client) => {
            capturedClient = client;
            await client.prefetchQuery({
                queryKey: ["projects", "list"],
                queryFn: async () => [{ id: "proj-1" }],
            });
        },
    ]);

    expect(dehydrated.queries).toHaveLength(1);
    expect(dehydrated.queries[0]?.queryKey).toEqual(["projects", "list"]);
    expect(dehydrated.queries[0]?.state.data).toEqual([{ id: "proj-1" }]);
    expect(capturedClient?.getQueryCache().getAll()).toEqual([]);
    expect(capturedClient?.getDefaultOptions().queries?.gcTime).toBe(Infinity);
});

it("clears the QueryClient even when the prefetch budget expires", async () => {
    let capturedClient: PrefetchClient | undefined;

    const dehydrated = await prefetchQueries(
        [
            async (client) => {
                capturedClient = client;
                await client.prefetchQuery({
                    queryKey: ["fast"],
                    queryFn: async () => "ok",
                });
            },
            async (client) => {
                await client.prefetchQuery({
                    queryKey: ["slow"],
                    queryFn: () => new Promise<string>(() => {}),
                });
            },
        ],
        20,
    );

    expect(dehydrated.queries.map((query) => query.queryKey)).toEqual([["fast"]]);
    expect(capturedClient?.getQueryCache().getAll()).toEqual([]);
});
