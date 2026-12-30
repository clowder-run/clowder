/** Runs `run` on every item, at most `concurrency` at once. The first error stops it, once what already runs is done. */
export async function runBounded<T>(
    items: readonly T[],
    concurrency: number,
    run: (item: T, index: number) => Promise<void>,
) {
    if (items.length === 0) return;

    let next = 0;
    let firstError: Error | undefined;

    const worker = async () => {
        while (!firstError && next < items.length) {
            const index = next++;
            const item = items[index];

            if (item === undefined) return;

            try {
                await run(item, index);
            } catch (error) {
                firstError ??= error instanceof Error ? error : new Error(String(error));

                return;
            }
        }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));

    if (firstError) throw firstError;
}
