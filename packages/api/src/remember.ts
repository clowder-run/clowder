import { createHash } from "node:crypto";

/** Runs `compute` once per `key`, keeping the `limit` newest results. */
export function remember<T>(cache: Map<string, T>, key: string, limit: number, compute: () => T) {
    const cached = cache.get(key);

    if (cached !== undefined) return cached;

    const value = compute();

    if (cache.size >= limit) cache.delete(cache.keys().next().value!);

    cache.set(key, value);

    return value;
}

/** A key for JSON data that holds none of it, since specs and Variables carry secrets. */
export function digestKey<T>(value: T) {
    return createHash("sha256").update(JSON.stringify(value)).digest("base64");
}
