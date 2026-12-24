type Tile<T> = { item: T; x: number; y: number; width: number; height: number };

/**
 * Fills a box with a tile per item, as large as its size. Squarified: a row takes one more item for
 * as long as that makes its tiles squarer.
 */
export function storageTiles<T extends { size: number }>(
    items: T[],
    width: number,
    height: number,
): Tile<T>[] {
    const tiles: Tile<T>[] = [];
    let left = items.filter(({ size }) => size > 0).toSorted((a, b) => b.size - a.size);
    let box = { x: 0, y: 0, width, height };

    const sum = (row: T[]) => row.reduce((total, { size }) => total + size, 0);

    while (left.length && box.width > 0 && box.height > 0) {
        const { x, y } = box;
        const across = box.width >= box.height;
        const side = Math.min(box.width, box.height);
        const perByte = (box.width * box.height) / sum(left);
        const depth = (row: T[]) => (sum(row) * perByte) / side;

        /** How far from square the row's worst tile is. */
        const worst = (row: T[]) =>
            Math.max(
                ...row.map(({ size }) => {
                    const ratio = (size * perByte) / depth(row) ** 2;

                    return Math.max(ratio, 1 / ratio);
                }),
            );

        let count = 1;

        while (
            count < left.length &&
            worst(left.slice(0, count + 1)) <= worst(left.slice(0, count))
        )
            count += 1;

        const row = left.slice(0, count);
        const deep = depth(row);
        let along = 0;

        for (const item of row) {
            const long = (item.size * perByte) / deep;

            tiles.push(
                across
                    ? { item, x, y: y + along, width: deep, height: long }
                    : { item, x: x + along, y, width: long, height: deep },
            );
            along += long;
        }

        left = left.slice(count);
        box = across
            ? { x: x + deep, y, width: box.width - deep, height: box.height }
            : { x, y: y + deep, width: box.width, height: box.height - deep };
    }

    return tiles;
}
